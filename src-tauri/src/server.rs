//! Local control API on 127.0.0.1:<port>
//!
//!   GET  /state   -> current presence payload
//!   POST /state   -> {"state"?, "intensity"?, "amplitude"?, "theme"?, "label"?,
//!                     "body"?, "gesture"?, "words"?}   (needs "state", "body" or "gesture")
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
    /// `{"heartbeat": true}` only refreshes the idle timer (any message does that too).
    #[serde(default)]
    #[allow(dead_code)]
    pub heartbeat: bool,
}

pub struct PresenceStore {
    inner: Mutex<StoreInner>,
}

struct StoreInner {
    current: Presence,
    last_update: Instant,
    /// Set by context-menu presets: exempt from the idle timeout until the next API update.
    sticky: bool,
}

impl PresenceStore {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(StoreInner {
                current: Presence::default(),
                last_update: Instant::now(),
                sticky: false,
            }),
        }
    }

    pub fn snapshot(&self) -> Presence {
        let mut p = self.inner.lock().unwrap().current.clone();
        p.amplitude = None;
        p
    }

    /// Merge an update. Returns the payload to emit (None for a bare heartbeat).
    pub fn apply(&self, u: Update, sticky: bool) -> Option<Presence> {
        let mut s = self.inner.lock().unwrap();
        s.last_update = Instant::now();
        s.sticky = sticky;
        let body = u.body.and_then(sanitize_body);
        let gesture = u.gesture.and_then(sanitize_gesture);
        let words = u.words.and_then(sanitize_words);
        let voices = u.voices.map(sanitize_voices);
        let changes_anything = u.state.is_some()
            || u.intensity.is_some()
            || u.amplitude.is_some()
            || u.theme.is_some()
            || u.label.is_some()
            || body.is_some()
            || gesture.is_some()
            || words.is_some()
            || voices.is_some();
        if !changes_anything {
            return None;
        }
        if let Some(st) = u.state {
            if st != s.current.state && u.label.is_none() {
                s.current.label.clear();
            }
            s.current.state = st;
        }
        if let Some(i) = u.intensity {
            s.current.intensity = clamp01(i);
        }
        if let Some(t) = u.theme {
            s.current.theme = t;
        }
        if let Some(l) = u.label {
            s.current.label = l.chars().take(120).collect();
        }
        if let Some(v) = voices {
            s.current.voices = v;
        }
        if let Some(serde_json::Value::Object(new)) = body {
            merge_body(&mut s.current.body, new);
        }
        let mut out = s.current.clone();
        out.amplitude = u.amplitude.map(clamp01);
        out.gesture = gesture;
        out.words = words;
        Some(out)
    }

    fn expire(&self, timeout: Duration) -> Option<Presence> {
        let mut s = self.inner.lock().unwrap();
        if s.sticky || s.current.state == PresenceState::Idle || s.last_update.elapsed() < timeout {
            return None;
        }
        s.current.state = PresenceState::Idle;
        s.current.label.clear();
        s.current.voices = serde_json::Value::Array(Vec::new());
        s.last_update = Instant::now();
        let mut out = s.current.clone();
        out.amplitude = None;
        Some(out)
    }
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

fn apply_and_emit(app: &AppHandle, u: Update) {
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
    if u.state.is_none() && u.body.is_none() && u.gesture.is_none() && u.voices.is_none() {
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
