//! Several Claude sessions at once (v0.4).
//!
//! Every update names its session (`local:<id>` from hooks on this machine, `cloud:<id>`
//! from the relay; updates without one belong to `_`). One session leads: its state, body
//! and tool voices are what AETHER shows. The lead keeps the body until it goes quiet, or
//! sits idle while another session works. Other active sessions appear as side voices,
//! each moving in the verb of what it is doing.

use crate::server::{Presence, PresenceState};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

pub const DEFAULT_SESSION: &str = "_";
/// A lead with no update for this long gives way to the next session that posts.
pub const LEAD_STALE: Duration = Duration::from_secs(25);
/// Another session shows as a voice while it has posted within this window.
pub const OTHER_ACTIVE: Duration = Duration::from_secs(45);
/// Sessions silent this long are forgotten.
pub const SESSION_FORGET: Duration = Duration::from_secs(180);

const SESSION_MAX_LEN: usize = 64;
const OTHER_VOICES_MAX: usize = 2;
const VOICES_MAX: usize = 3;
const VOICE_ID_MAX: usize = 30;
const OTHER_WEIGHT: f64 = 0.3;
const VERBS: [&str; 12] = [
    "rest", "hold", "explore", "coalesce", "grow", "follow", "lead", "evolve", "deduce", "probe",
    "weave", "scatter",
];

pub struct SessionInfo {
    pub presence: Presence,
    pub last: Instant,
}

impl SessionInfo {
    pub fn new(now: Instant) -> Self {
        Self { presence: Presence::default(), last: now }
    }
}

pub type Sessions = HashMap<String, SessionInfo>;

/// A safe map key: letters, digits and `: _ - .`, at most 64 characters.
pub fn session_key(raw: Option<&str>) -> String {
    let clean: String = raw
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-' | '.'))
        .take(SESSION_MAX_LEN)
        .collect();
    if clean.is_empty() {
        DEFAULT_SESSION.into()
    } else {
        clean
    }
}

/// Whether the current lead keeps the body when another session posts.
pub fn lead_holds(sessions: &Sessions, lead: &str, poster_idle: bool) -> bool {
    sessions.get(lead).is_some_and(|l| {
        l.last.elapsed() < LEAD_STALE && (l.presence.state != PresenceState::Idle || poster_idle)
    })
}

/// The most recently active non-idle session other than the lead, if any posted within `within`.
pub fn successor(sessions: &Sessions, lead: &str, within: Duration) -> Option<String> {
    sessions
        .iter()
        .filter(|(k, v)| {
            k.as_str() != lead
                && v.presence.state != PresenceState::Idle
                && v.last.elapsed() < within
        })
        .max_by_key(|(_, v)| v.last)
        .map(|(k, _)| k.clone())
}

/// The verb a whole session is moving in: its mind's verb, else that of its latest tool,
/// else one implied by its state.
pub fn verb_of(p: &Presence) -> &'static str {
    let mind = p.body.get("mind").and_then(Value::as_str).unwrap_or("rest");
    if let Some(v) = VERBS.iter().find(|v| **v == mind && **v != "rest") {
        return v;
    }
    let tool = p.voices.as_array().and_then(|a| a.last()).and_then(|v| v.get("verb")).and_then(Value::as_str);
    if let Some(v) = tool.and_then(|t| VERBS.iter().find(|v| **v == t)) {
        return v;
    }
    match p.state {
        PresenceState::Idle => "rest",
        PresenceState::Listening => "hold",
        PresenceState::Thinking => "evolve",
        PresenceState::Executing => "probe",
        PresenceState::Speaking => "weave",
        PresenceState::Error => "scatter",
    }
}

/// What AETHER shows: the lead's presence, with other active sessions as its first voices.
pub fn compose(sessions: &Sessions, lead: &str) -> Presence {
    let base = sessions.get(lead).map(|l| l.presence.clone()).unwrap_or_default();
    let mut others: Vec<(&String, &SessionInfo)> = sessions
        .iter()
        .filter(|(k, v)| {
            k.as_str() != lead
                && v.presence.state != PresenceState::Idle
                && v.last.elapsed() < OTHER_ACTIVE
        })
        .collect();
    others.sort_by(|a, b| b.1.last.cmp(&a.1.last));
    let mut voices: Vec<Value> = others
        .iter()
        .take(OTHER_VOICES_MAX)
        .map(|(k, v)| {
            let id: String = k.chars().take(VOICE_ID_MAX).collect();
            json!({ "id": format!("s:{id}"), "verb": verb_of(&v.presence), "weight": OTHER_WEIGHT })
        })
        .collect();
    if let Some(own) = base.voices.as_array() {
        voices.extend(own.iter().cloned());
    }
    voices.truncate(VOICES_MAX);
    Presence { voices: Value::Array(voices), amplitude: None, gesture: None, words: None, ..base }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(state: PresenceState, mind: Option<&str>, ago: Duration) -> SessionInfo {
        let mut p = Presence { state, ..Presence::default() };
        if let Some(m) = mind {
            p.body = json!({ "mind": m });
        }
        let last = Instant::now().checked_sub(ago).expect("uptime longer than test offsets");
        SessionInfo { presence: p, last }
    }

    #[test]
    fn keys_are_cleaned_and_defaulted() {
        assert_eq!(session_key(Some("cloud:abc-1.2_x")), "cloud:abc-1.2_x");
        assert_eq!(session_key(Some("a b/c")), "abc");
        assert_eq!(session_key(Some("")), DEFAULT_SESSION);
        assert_eq!(session_key(None), DEFAULT_SESSION);
        assert_eq!(session_key(Some(&"x".repeat(100))).len(), 64);
    }

    #[test]
    fn verbs_come_from_mind_then_state() {
        assert_eq!(verb_of(&info(PresenceState::Thinking, Some("deduce"), Duration::ZERO).presence), "deduce");
        assert_eq!(verb_of(&info(PresenceState::Executing, Some("rest"), Duration::ZERO).presence), "probe");
        assert_eq!(verb_of(&info(PresenceState::Speaking, Some("nonsense"), Duration::ZERO).presence), "weave");
        let mut searching = info(PresenceState::Executing, None, Duration::ZERO);
        searching.presence.voices = json!([{ "id": "t", "verb": "explore" }]);
        assert_eq!(verb_of(&searching.presence), "explore");
    }

    #[test]
    fn lead_holds_until_stale_or_idle() {
        let mut s = Sessions::new();
        s.insert("a".into(), info(PresenceState::Thinking, None, Duration::from_secs(1)));
        assert!(lead_holds(&s, "a", false));
        s.insert("a".into(), info(PresenceState::Thinking, None, LEAD_STALE + Duration::from_secs(1)));
        assert!(!lead_holds(&s, "a", false));
        s.insert("a".into(), info(PresenceState::Idle, None, Duration::from_secs(1)));
        assert!(!lead_holds(&s, "a", false), "an idle lead yields to a working session");
        assert!(lead_holds(&s, "a", true), "but not to another idle one");
        assert!(!lead_holds(&s, "missing", false));
    }

    #[test]
    fn other_sessions_become_voices_before_the_leads_own() {
        let mut s = Sessions::new();
        let mut lead = info(PresenceState::Executing, None, Duration::ZERO);
        lead.presence.voices = json!([{ "id": "t1", "verb": "follow" }, { "id": "t2", "verb": "grow" }]);
        s.insert("lead".into(), lead);
        s.insert("cloud:b".into(), info(PresenceState::Thinking, Some("deduce"), Duration::from_secs(2)));
        s.insert("cloud:c".into(), info(PresenceState::Idle, None, Duration::from_secs(1)));
        s.insert("cloud:d".into(), info(PresenceState::Executing, None, OTHER_ACTIVE + Duration::from_secs(1)));
        let p = compose(&s, "lead");
        assert_eq!(p.state, PresenceState::Executing);
        let v = p.voices.as_array().unwrap();
        assert_eq!(v.len(), 3);
        assert_eq!(v[0]["id"], "s:cloud:b");
        assert_eq!(v[0]["verb"], "deduce");
        assert_eq!(v[1]["id"], "t1");
    }

    #[test]
    fn successor_is_the_latest_working_session() {
        let mut s = Sessions::new();
        s.insert("lead".into(), info(PresenceState::Thinking, None, Duration::from_secs(60)));
        s.insert("b".into(), info(PresenceState::Thinking, None, Duration::from_secs(5)));
        s.insert("c".into(), info(PresenceState::Executing, None, Duration::from_secs(1)));
        s.insert("d".into(), info(PresenceState::Idle, None, Duration::ZERO));
        assert_eq!(successor(&s, "lead", Duration::from_secs(15)).as_deref(), Some("c"));
        assert_eq!(successor(&s, "lead", Duration::from_millis(500)), None);
    }
}
