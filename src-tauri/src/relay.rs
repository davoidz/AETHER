//! Cloud relay subscriber (v0.4): one outbound WebSocket to the AETHER relay, so Claude
//! sessions running elsewhere (cloud threads) can drive this window. See docs/RELAY.md.
//!
//! Configured by ~/.aether-presence/relay.json `{"url": "https://…", "subscribe_token": "…"}`
//! or the AETHER_RELAY_URL and AETHER_RELAY_SUBSCRIBE_TOKEN environment variables.
//! Without either, nothing connects.

use crate::server::{apply_and_emit, Update};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest, http::HeaderValue, protocol::WebSocketConfig, Message,
};

const PING_EVERY: Duration = Duration::from_secs(30);
/// No message (not even a pong) for this long: the connection is dead, reconnect.
const SILENCE_LIMIT: Duration = Duration::from_secs(75);
/// A connection that lasted this long was healthy: the next retry starts fast again.
const HEALTHY_AFTER: Duration = Duration::from_secs(30);
const BACKOFF_MAX_SECS: u64 = 60;
/// Relayed updates are under 8 KB; refuse anything far bigger.
const MAX_MESSAGE: usize = 64 * 1024;
const SESSION_MAX_LEN: usize = 48;

#[derive(Deserialize)]
struct RelayConfig {
    url: String,
    subscribe_token: String,
}

#[derive(Deserialize)]
struct Envelope {
    session: String,
    payload: serde_json::Value,
}

fn load_config() -> Option<RelayConfig> {
    if let (Ok(url), Ok(subscribe_token)) = (
        std::env::var("AETHER_RELAY_URL"),
        std::env::var("AETHER_RELAY_SUBSCRIBE_TOKEN"),
    ) {
        return Some(RelayConfig { url, subscribe_token });
    }
    let path = dirs::home_dir()?.join(".aether-presence").join("relay.json");
    let text = std::fs::read_to_string(&path).ok()?;
    match serde_json::from_str::<RelayConfig>(&text) {
        Ok(c) => Some(c),
        Err(e) => {
            eprintln!("[aether] ignoring malformed {}: {e}", path.display());
            None
        }
    }
}

/// `https://host` -> `wss://host/v1/subscribe`. Plain http (ws) is allowed only for a relay on
/// this machine (`wrangler dev`), so the token never crosses a network unencrypted.
fn subscribe_url(base: &str) -> Option<String> {
    let base = base.trim().trim_end_matches('/');
    if let Some(host) = base.strip_prefix("https://") {
        return Some(format!("wss://{host}/v1/subscribe"));
    }
    let host = base.strip_prefix("http://")?;
    let name = host.split(':').next().unwrap_or("");
    matches!(name, "localhost" | "127.0.0.1").then(|| format!("ws://{host}/v1/subscribe"))
}

/// A relayed message as a local update, tagged `cloud:<session>` so it can never pose as a
/// session on this machine.
fn to_update(text: &str) -> Option<Update> {
    let env: Envelope = serde_json::from_str(text).ok()?;
    let session: String = env
        .session
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(SESSION_MAX_LEN)
        .collect();
    if session.is_empty() {
        return None;
    }
    let mut u: Update = serde_json::from_value(env.payload).ok()?;
    u.session = Some(format!("cloud:{session}"));
    Some(u)
}

pub async fn run(app: AppHandle) {
    let Some(cfg) = load_config() else { return };
    let Some(url) = subscribe_url(&cfg.url) else {
        eprintln!("[aether] relay url must start with https:// (http:// only for localhost)");
        return;
    };
    let Ok(auth) = HeaderValue::from_str(&format!("Bearer {}", cfg.subscribe_token.trim())) else {
        eprintln!("[aether] relay subscribe_token has characters a header cannot carry");
        return;
    };
    let mut backoff = 1;
    loop {
        let began = Instant::now();
        if let Err(e) = session(&app, &url, &auth).await {
            eprintln!("[aether] relay: {e}; retrying in {backoff}s");
        }
        // Only a connection that held for a while resets the backoff, so two subscribers that
        // keep replacing each other (or a relay that drops at once) can't spin a fast loop.
        if began.elapsed() >= HEALTHY_AFTER {
            backoff = 1;
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(BACKOFF_MAX_SECS);
    }
}

/// One connection's lifetime: Ok when the relay closed it normally.
async fn session(app: &AppHandle, url: &str, auth: &HeaderValue) -> Result<(), String> {
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    req.headers_mut().insert("Authorization", auth.clone());
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let (ws, _) = tokio_tungstenite::connect_async_with_config(req, Some(config), false)
        .await
        .map_err(|e| e.to_string())?;
    eprintln!("[aether] relay connected");
    let (mut tx, mut rx) = ws.split();
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut last_heard = Instant::now();
    loop {
        tokio::select! {
            msg = rx.next() => {
                last_heard = Instant::now();
                match msg {
                    Some(Ok(Message::Text(t))) => {
                        if let Some(u) = to_update(t.as_str()) {
                            apply_and_emit(app, u);
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return Ok(()),
                    Some(Err(e)) => return Err(e.to_string()),
                    Some(Ok(_)) => {}
                }
            },
            _ = ping.tick() => {
                // The relay answers every "ping" with "pong": silence means a dead connection
                // (sleep, a dropped NAT mapping) that TCP alone may not notice for minutes.
                if last_heard.elapsed() > SILENCE_LIMIT {
                    return Err("no answer from the relay".into());
                }
                tx.send(Message::Text("ping".into())).await.map_err(|e| e.to_string())?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_map_to_websocket_endpoints() {
        assert_eq!(subscribe_url("https://r.example.dev/").as_deref(), Some("wss://r.example.dev/v1/subscribe"));
        assert_eq!(subscribe_url("http://127.0.0.1:8787").as_deref(), Some("ws://127.0.0.1:8787/v1/subscribe"));
        assert_eq!(subscribe_url("http://localhost:8787").as_deref(), Some("ws://localhost:8787/v1/subscribe"));
        assert_eq!(subscribe_url("http://r.example.dev"), None, "no cleartext over a network");
        assert_eq!(subscribe_url("ftp://x"), None);
    }

    #[test]
    fn relayed_sessions_are_tagged_and_cleaned() {
        let u = to_update(r#"{"session":"abc-1/../x","payload":{"state":"thinking"},"at":1}"#).unwrap();
        assert_eq!(u.session.as_deref(), Some("cloud:abc-1..x"));
        assert!(to_update(r#"{"session":"local:me","payload":{}}"#).unwrap().session.unwrap().starts_with("cloud:"));
        assert!(to_update(r#"{"session":"","payload":{}}"#).is_none());
        assert!(to_update("pong").is_none());
    }
}
