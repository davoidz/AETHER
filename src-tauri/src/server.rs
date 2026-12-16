//! Local control API on 127.0.0.1:<port>
//!
//!   GET  /state   -> current presence payload
//!   POST /state   -> {"state"?, "intensity"?, "amplitude"?, "theme"?, "label"?,
//!                     "body"?, "gesture"?, "words"?, "voices"?, "session"?}
//!                    (needs "state", "body", "gesture" or "voices"; or {"heartbeat": true})
//!
//!   Sessions (v0.4): "session" names the Claude session an update comes from. One session
//!   leads the body; other active sessions show as voices (see sessions.rs).
//!
//!   Body language (v0.2): "body" is an object of continuous posture dials that
//!   persists until replaced (see docs/BODY-LANGUAGE.md); "gesture" is a one-shot
//!   motion name; "words" are a few key terms to drift through the lattice once.
//!   GET  /ws      -> WebSocket; same JSON per message (state may be omitted to stream
//!                    amplitude only), or {"heartbeat": true} to hold the current state.
//!   GET  /health  -> "ok"
//!
//! Every accepted update is forwarded to the webview as the `aether://state` event.
//! A watchdog reverts to idle after `idle_timeout_secs` without updates.

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Request, State,
    },
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

use crate::sessions::{
    compose, lead_holds, session_key, successor, SessionInfo, Sessions, DEFAULT_SESSION,
    SESSION_FORGET,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PresenceState {
    Idle,
    Listening,
    Thinking,
    Executing,
    Speaking,
    Error,
}

/// What the webview receives. `amplitude` is only present when the triggering
/// update carried one, so the renderer can tell a live stream from a stale value.
#[derive(Debug, Clone, Serialize)]
pub struct Presence {
    pub state: PresenceState,
    pub intensity: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amplitude: Option<f32>,
    pub theme: String,
    pub label: String,
    /// Continuous posture dials; `null` until a client sends one.
    pub body: serde_json::Value,
    /// One-shot gesture, only on the update that carried it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gesture: Option<String>,
    /// v0.3: things being done at once, `[{id, verb, weight?, delegated?}]`; persists until replaced.
    pub voices: serde_json::Value,
    /// Key terms to show once, only on the update that carried them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<String>>,
}

impl Default for Presence {
    fn default() -> Self {
        Self {
            state: PresenceState::Idle,
            intensity: 0.5,
            amplitude: None,
            theme: "default".into(),
            label: String::new(),
            body: serde_json::Value::Null,
            voices: serde_json::Value::Array(Vec::new()),
            gesture: None,
            words: None,
        }
    }
}

const BODY_MAX_KEYS: usize = 16;
const KEY_MAX_LEN: usize = 24;
const GESTURE_MAX_LEN: usize = 24;
const WORDS_MAX: usize = 8;
const WORD_MAX_LEN: usize = 32;
const VOICES_MAX: usize = 3;

/// Keep at most three well-formed voices: a short verb, an optional id, weight and flag.
fn sanitize_voices(v: Vec<serde_json::Value>) -> serde_json::Value {
    let clean: Vec<serde_json::Value> = v
        .into_iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let verb = obj.get("verb")?.as_str()?;
            if verb.is_empty() || verb.len() > 16 || !verb.chars().all(|c| c.is_ascii_lowercase()) {
                return None;
            }
            let mut out = serde_json::Map::new();
            out.insert("verb".into(), serde_json::json!(verb));
            if let Some(id) = obj.get("id").and_then(|x| x.as_str()) {
                out.insert("id".into(), serde_json::json!(id.chars().take(40).collect::<String>()));
            }
            if let Some(w) = obj.get("weight").and_then(|x| x.as_f64()).filter(|w| w.is_finite()) {
                out.insert("weight".into(), serde_json::json!(w.clamp(0.0, 1.0)));
            }
            if obj.get("delegated").and_then(|x| x.as_bool()) == Some(true) {
                out.insert("delegated".into(), serde_json::json!(true));
            }
            Some(serde_json::Value::Object(out))
        })
        .take(VOICES_MAX)
        .collect();
    serde_json::Value::Array(clean)
}

/// Keep only numeric / short-string body dials so a client can't push large blobs.
fn sanitize_body(v: serde_json::Value) -> Option<serde_json::Value> {
    let obj = v.as_object()?;
    let clean: serde_json::Map<String, serde_json::Value> = obj
        .iter()
        .filter(|(k, _)| k.len() <= KEY_MAX_LEN)
        .filter_map(|(k, v)| match v {
            serde_json::Value::Number(n) => n
                .as_f64()
                .filter(|f| f.is_finite())
                .map(|f| (k.clone(), serde_json::json!(f.clamp(-100.0, 100.0)))),
            serde_json::Value::String(s) if s.chars().count() <= KEY_MAX_LEN => {
                Some((k.clone(), v.clone()))
            }
            _ => None,
        })
        .take(BODY_MAX_KEYS)
        .collect();
    Some(serde_json::Value::Object(clean))
}

/// Merge new dials into the stored body: senders may update a few dials at a time.
fn merge_body(cur: &mut serde_json::Value, new: serde_json::Map<String, serde_json::Value>) {
    if !cur.is_object() {
        *cur = serde_json::Value::Object(serde_json::Map::new());
    }
    if let Some(obj) = cur.as_object_mut() {
        for (k, v) in new {
            if obj.contains_key(&k) || obj.len() < BODY_MAX_KEYS {
                obj.insert(k, v);
            }
        }
    }
}

fn sanitize_gesture(g: String) -> Option<String> {
    let g: String = g.trim().chars().take(GESTURE_MAX_LEN).collect();
    (!g.is_empty()).then_some(g)
}

fn sanitize_words(w: Vec<String>) -> Option<Vec<String>> {
    let clean: Vec<String> = w
        .into_iter()
        .map(|s| s.trim().chars().take(WORD_MAX_LEN).collect::<String>())
        .filter(|s| !s.is_empty())
        .take(WORDS_MAX)
        .collect();
    (!clean.is_empty()).then_some(clean)
}

#[derive(Debug, Default, Deserialize)]
pub struct Update {
    pub state: Option<PresenceState>,
    pub intensity: Option<f32>,
    pub amplitude: Option<f32>,
    pub theme: Option<String>,
    pub label: Option<String>,
    pub body: Option<serde_json::Value>,
    pub gesture: Option<String>,
    pub words: Option<Vec<String>>,
    pub voices: Option<Vec<serde_json::Value>>,
    /// Which Claude session sent this (`local:<id>`, `cloud:<id>`); absent means `_`.
    pub session: Option<String>,
    /// `{"heartbeat": true}` only refreshes the idle timer (any message does that too).
    #[serde(default)]
    pub heartbeat: bool,
}

pub struct PresenceStore {
    inner: Mutex<StoreInner>,
}

struct StoreInner {
    /// What the webview shows: the lead session's presence, other sessions as voices.
    current: Presence,
    /// Last update from the lead (drives the idle timeout).
    last_update: Instant,
    /// Set by context-menu presets: exempt from the idle timeout until the next API update.
    sticky: bool,
    sessions: Sessions,
    lead: String,
}

/// An update's fields after sanitizing, ready to apply to one session's presence.
struct Parts {
    state: Option<PresenceState>,
    intensity: Option<f32>,
    amplitude: Option<f32>,
    theme: Option<String>,
    label: Option<String>,
    body: Option<serde_json::Value>,
    gesture: Option<String>,
    words: Option<Vec<String>>,
    voices: Option<serde_json::Value>,
}

impl Parts {
    fn from_update(u: Update) -> Self {
        Self {
            state: u.state,
            intensity: u.intensity,
            amplitude: u.amplitude,
            theme: u.theme.map(sanitize_theme),
            label: u.label,
            body: u.body.and_then(sanitize_body),
            gesture: u.gesture.and_then(sanitize_gesture),
            words: u.words.and_then(sanitize_words),
            voices: u.voices.map(sanitize_voices),
        }
    }

    fn changes_anything(&self) -> bool {
        self.state.is_some()
            || self.intensity.is_some()
            || self.amplitude.is_some()
            || self.theme.is_some()
            || self.label.is_some()
            || self.body.is_some()
            || self.gesture.is_some()
            || self.words.is_some()
            || self.voices.is_some()
    }

    /// The persistent fields; one-shot ones (amplitude, gesture, words) ride on the emitted copy.
    fn apply_to(&self, p: &mut Presence) {
        if let Some(st) = self.state {
            if st != p.state && self.label.is_none() {
                p.label.clear();
            }
            p.state = st;
        }
        if let Some(i) = self.intensity {
            p.intensity = clamp01(i);
        }
        if let Some(t) = &self.theme {
            p.theme = t.clone();
        }
        if let Some(l) = &self.label {
            p.label = l.chars().take(120).collect();
        }
        if let Some(v) = &self.voices {
            p.voices = v.clone();
        }
        if let Some(serde_json::Value::Object(new)) = &self.body {
            merge_body(&mut p.body, new.clone());
        }
    }
}

impl PresenceStore {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(StoreInner {
                current: Presence::default(),
                last_update: Instant::now(),
                sticky: false,
                sessions: Sessions::new(),
                lead: DEFAULT_SESSION.into(),
            }),
        }
    }

    pub fn snapshot(&self) -> Presence {
        let mut p = self.inner.lock().unwrap().current.clone();
        p.amplitude = None;
        p
    }

    /// Merge an update into its session. Returns the payload to emit, or None when what
    /// AETHER shows did not change (a bare heartbeat, or a background session's detail).
    pub fn apply(&self, u: Update, sticky: bool) -> Option<Presence> {
        let key = session_key(u.session.as_deref());
        let parts = Parts::from_update(u);
        let mut guard = self.inner.lock().unwrap();
        let s = &mut *guard;
        let now = Instant::now();
        let info = s.sessions.entry(key.clone()).or_insert_with(|| SessionInfo::new(now));
        info.last = now;
        if !parts.changes_anything() {
            if key == s.lead {
                s.last_update = now;
            }
            return None;
        }
        parts.apply_to(&mut info.presence);
        let poster_idle = info.presence.state == PresenceState::Idle;
        // Presets (sticky) take over at once, and any update replaces a preset.
        if sticky || s.sticky || key == s.lead || !lead_holds(&s.sessions, &s.lead, poster_idle) {
            s.lead = key.clone();
        }
        let is_lead = s.lead == key;
        if is_lead {
            s.last_update = now;
            s.sticky = sticky;
        }
        let next = compose(&s.sessions, &s.lead);
        let visible_change = next.state != s.current.state || next.voices != s.current.voices;
        s.current = next;
        if !is_lead && !visible_change {
            return None;
        }
        let mut out = s.current.clone();
        if is_lead {
            out.amplitude = parts.amplitude.map(clamp01);
            out.gesture = parts.gesture;
            out.words = parts.words;
        }
        Some(out)
    }

    /// Idle watchdog: hands the body to another working session when the lead goes quiet or
    /// idle, or reverts to idle; also drops voices of sessions that stopped posting.
    fn expire(&self, timeout: Duration) -> Option<Presence> {
        let mut guard = self.inner.lock().unwrap();
        let s = &mut *guard;
        let lead = s.lead.clone();
        s.sessions.retain(|k, v| *k == lead || v.last.elapsed() < SESSION_FORGET);
        let lead_idle = s.sessions.get(&s.lead).map_or(true, |l| l.presence.state == PresenceState::Idle);
        let lead_quiet = s.last_update.elapsed() >= timeout;
        if !s.sticky && (lead_idle || lead_quiet) {
            if let Some(next) = successor(&s.sessions, &s.lead, timeout) {
                s.lead = next;
                s.last_update = Instant::now();
            } else if !lead_quiet {
                // idle already, nobody else working: nothing to do
            } else if let Some(l) = s.sessions.get_mut(&s.lead) {
                if l.presence.state != PresenceState::Idle {
                    l.presence.state = PresenceState::Idle;
                    l.presence.label.clear();
                    l.presence.voices = serde_json::Value::Array(Vec::new());
                    s.last_update = Instant::now();
                }
            }
        }
        let next = compose(&s.sessions, &s.lead);
        if next.state == s.current.state && next.voices == s.current.voices && next.label == s.current.label {
            return None;
        }
        s.current = next;
        Some(s.current.clone())
    }
}

/// The webview knows two themes; anything else is the default (and never grows the payload).
fn sanitize_theme(t: String) -> String {
    if t == "monochrome" { t } else { "default".into() }
}

fn clamp01(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

pub fn emit(app: &AppHandle, p: &Presence) {
    let _ = app.emit("aether://state", p);
}

pub fn apply_and_emit(app: &AppHandle, u: Update) {
    let store = app.state::<PresenceStore>();
    if let Some(p) = store.apply(u, false) {
        emit(app, &p);
    }
}

// ------------------------------------------------------------------ handlers

async fn get_state(State(app): State<AppHandle>) -> Json<Presence> {
    Json(app.state::<PresenceStore>().snapshot())
}

async fn post_state(State(app): State<AppHandle>, Json(u): Json<Update>) -> Response {
    if !u.heartbeat && u.state.is_none() && u.body.is_none() && u.gesture.is_none() && u.voices.is_none() {
        return (StatusCode::UNPROCESSABLE_ENTITY, Json(serde_json::json!({"error": "\"state\", \"body\", \"gesture\" or \"voices\" is required"})))
            .into_response();
    }
    apply_and_emit(&app, u);
    (StatusCode::OK, Json(app.state::<PresenceStore>().snapshot())).into_response()
}

async fn ws_upgrade(State(app): State<AppHandle>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| ws_session(app, socket))
}

async fn ws_session(app: AppHandle, mut socket: WebSocket) {
    if let Ok(hello) = serde_json::to_string(&app.state::<PresenceStore>().snapshot()) {
        let _ = socket.send(Message::Text(hello.into())).await;
    }
    while let Some(Ok(msg)) = socket.recv().await {
        let text = match msg {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        match serde_json::from_str::<Update>(&text) {
            Ok(u) => apply_and_emit(&app, u),
            Err(e) => {
                let err = serde_json::json!({ "error": e.to_string() }).to_string();
                if socket.send(Message::Text(err.into())).await.is_err() {
                    break;
                }
            }
        }
    }
}

/// Browsers attach an Origin header; CLI tools and scripts don't. Refuse any
/// non-local web origin so a random web page can't drive (or flood) the presence.
async fn local_origin_only(req: Request, next: Next) -> Response {
    if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let host = origin.split("://").nth(1).unwrap_or("").split(':').next().unwrap_or("");
        let ok = origin == "null" || matches!(host, "localhost" | "127.0.0.1" | "tauri.localhost");
        if !ok {
            return (StatusCode::FORBIDDEN, "non-local origin").into_response();
        }
    }
    next.run(req).await
}

pub async fn run(app: AppHandle, port: u16, idle_timeout: Duration) {
    // idle watchdog
    let wd_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        loop {
            tick.tick().await;
            if let Some(p) = wd_app.state::<PresenceStore>().expire(idle_timeout) {
                emit(&wd_app, &p);
            }
        }
    });

    let router = Router::new()
        .route("/state", get(get_state).post(post_state))
        .route("/ws", get(ws_upgrade))
        .route("/health", get(|| async { "ok" }))
        .layer(middleware::from_fn(local_origin_only))
        .with_state(app);

    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[aether] control server could not bind 127.0.0.1:{port}: {e}");
            return;
        }
    };
    eprintln!("[aether] control server on http://127.0.0.1:{port} (ws: /ws)");
    if let Err(e) = axum::serve(listener, router).await {
        eprintln!("[aether] control server stopped: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upd(session: &str, state: PresenceState, mind: &str) -> Update {
        Update {
            session: Some(session.into()),
            state: Some(state),
            body: Some(serde_json::json!({ "mind": mind })),
            ..Update::default()
        }
    }

    fn age(store: &PresenceStore, session: &str, by: Duration) {
        let mut s = store.inner.lock().unwrap();
        let info = s.sessions.get_mut(session).unwrap();
        info.last = info.last.checked_sub(by).unwrap();
        if s.lead == session {
            s.last_update = s.last_update.checked_sub(by).unwrap();
        }
    }

    #[test]
    fn a_second_session_becomes_a_voice_not_the_body() {
        let store = PresenceStore::new();
        store.apply(upd("local:a", PresenceState::Thinking, "deduce"), false).unwrap();
        let out = store.apply(upd("cloud:b", PresenceState::Executing, "grow"), false).unwrap();
        assert_eq!(out.state, PresenceState::Thinking, "the lead keeps the body");
        assert_eq!(out.voices[0]["id"], "s:cloud:b");
        assert_eq!(out.voices[0]["verb"], "grow");
        assert!(out.gesture.is_none());
    }

    #[test]
    fn a_background_update_that_changes_nothing_visible_is_not_emitted() {
        let store = PresenceStore::new();
        store.apply(upd("local:a", PresenceState::Thinking, "deduce"), false);
        store.apply(upd("cloud:b", PresenceState::Executing, "grow"), false);
        let same = Update { session: Some("cloud:b".into()), intensity: Some(0.9), ..Update::default() };
        assert!(store.apply(same, false).is_none());
    }

    #[test]
    fn a_quiet_lead_hands_over_to_the_next_poster() {
        let store = PresenceStore::new();
        store.apply(upd("local:a", PresenceState::Thinking, "deduce"), false);
        age(&store, "local:a", Duration::from_secs(30));
        let out = store.apply(upd("cloud:b", PresenceState::Executing, "grow"), false).unwrap();
        assert_eq!(out.state, PresenceState::Executing);
        assert_eq!(out.voices[0]["id"], "s:local:a", "the quiet session still shows as a voice");
    }

    #[test]
    fn the_watchdog_promotes_a_working_session_then_idles() {
        let store = PresenceStore::new();
        store.apply(upd("local:a", PresenceState::Thinking, "deduce"), false);
        store.apply(upd("cloud:b", PresenceState::Executing, "grow"), false);
        age(&store, "local:a", Duration::from_secs(20));
        let out = store.expire(Duration::from_secs(15)).unwrap();
        assert_eq!(out.state, PresenceState::Executing, "cloud:b took over");
        age(&store, "cloud:b", Duration::from_secs(20));
        let out = store.expire(Duration::from_secs(15)).unwrap();
        assert_eq!(out.state, PresenceState::Idle);
    }

    #[test]
    fn an_idle_lead_hands_over_at_once_to_a_working_session() {
        let store = PresenceStore::new();
        store.apply(upd("cloud:a", PresenceState::Thinking, "deduce"), false);
        store.apply(upd("local:b", PresenceState::Executing, "grow"), false);
        let done = store.apply(upd("cloud:a", PresenceState::Idle, "rest"), false).unwrap();
        assert_eq!(done.state, PresenceState::Idle);
        let out = store.expire(Duration::from_secs(15)).unwrap();
        assert_eq!(out.state, PresenceState::Executing, "local:b took over without waiting");
    }

    #[test]
    fn unknown_themes_become_the_default() {
        let store = PresenceStore::new();
        let u = Update { theme: Some("x".repeat(5000)), state: Some(PresenceState::Thinking), ..Update::default() };
        assert_eq!(store.apply(u, false).unwrap().theme, "default");
        let u = Update { theme: Some("monochrome".into()), state: Some(PresenceState::Thinking), ..Update::default() };
        assert_eq!(store.apply(u, false).unwrap().theme, "monochrome");
    }

    #[test]
    fn heartbeats_refresh_without_emitting() {
        let store = PresenceStore::new();
        store.apply(upd("local:a", PresenceState::Thinking, "evolve"), false);
        age(&store, "local:a", Duration::from_secs(20));
        let beat = Update { session: Some("local:a".into()), heartbeat: true, ..Update::default() };
        assert!(store.apply(beat, false).is_none());
        assert!(store.expire(Duration::from_secs(15)).is_none(), "the heartbeat kept it alive");
    }

    #[test]
    fn presets_take_over_and_any_update_replaces_them() {
        let store = PresenceStore::new();
        store.apply(upd("local:a", PresenceState::Thinking, "deduce"), false);
        let preset = Update { state: Some(PresenceState::Speaking), ..Update::default() };
        assert_eq!(store.apply(preset, true).unwrap().state, PresenceState::Speaking);
        let out = store.apply(upd("cloud:b", PresenceState::Executing, "grow"), false).unwrap();
        assert_eq!(out.state, PresenceState::Executing);
    }
}
