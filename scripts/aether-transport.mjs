// Where AETHER signals go: the AETHER app on this machine (default), or the cloud relay when
// ~/.aether/relay.json or AETHER_RELAY_URL names one (cloud sessions; see docs/RELAY.md).
// Sending never throws and never waits long: presence is an extra, Claude's work comes first.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const RELAY_CONFIG = join(homedir(), ".aether", "relay.json");
const PORT = Number(process.env.AETHER_PORT || 9420);
const STATE_URL = `http://127.0.0.1:${PORT}/state`;
const LOCAL_TIMEOUT_MS = 600;
const RELAY_TIMEOUT_S = 4;
const LABEL_MAX = 32;
const REPLY_MAX = 512;
// https only, except a relay on this machine (wrangler dev): a token never crosses a network in clear.
const RELAY_URL_RE = /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d+)?$/;

/** The relay settings, or null for local delivery. */
export function relayConfig(env = process.env, file = RELAY_CONFIG) {
  let cfg = {};
  if (!env.AETHER_RELAY_URL) {
    try {
      cfg = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }
  const url = String(env.AETHER_RELAY_URL || cfg.url || "").replace(/\/+$/, "");
  if (!RELAY_URL_RE.test(url)) return null;
  return {
    url,
    token: String(env.AETHER_RELAY_TOKEN || cfg.token || ""),
    words: env.AETHER_RELAY_WORDS === "1" || cfg.words === true,
  };
}

/**
 * What may leave this machine through the relay: the label keeps only the tool name
 * ("Bash: deploy prod" -> "Bash"), and key words from the reasoning stay home unless enabled.
 */
export function forRelay(payload, { words = false } = {}) {
  const { words: w, label, ...rest } = payload;
  const out = { ...rest };
  if (typeof label === "string") out.label = label.split(":")[0].slice(0, LABEL_MAX);
  if (words && Array.isArray(w) && w.length) out.words = w;
  return out;
}

/** A short session key: letters, digits and - only, at most 24 characters. */
export function sessionKey(raw) {
  return String(raw || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 24) || "default";
}

// curl config syntax: quote and escape, so the token never appears in a process list.
const curlQuote = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;

/** The curl config (read from stdin) for one publish. Exported for tests. */
export function curlConfig(cfg, body, env = process.env) {
  const lines = [
    `url = ${curlQuote(`${cfg.url}/v1/publish`)}`,
    "request = POST",
    "silent",
    `max-time = ${RELAY_TIMEOUT_S}`,
    `header = ${curlQuote("Content-Type: application/json")}`,
    `data-binary = ${curlQuote(body)}`,
  ];
  // Without a token here, a cloud environment's network secret adds the Authorization header.
  if (cfg.token) lines.push(`header = ${curlQuote(`Authorization: Bearer ${cfg.token}`)}`);
  // Cloud sandboxes route HTTPS through a proxy with its own CA; curl honours the proxy variables.
  const ca = env.CURL_CA_BUNDLE ? "" : env.SSL_CERT_FILE || env.NODE_EXTRA_CA_CERTS || "";
  if (ca) lines.push(`cacert = ${curlQuote(ca)}`);
  return `${lines.join("\n")}\n`;
}

/** How many AETHER windows the relay delivered to, from its reply; null when unknown. */
export function deliveredFrom(reply) {
  try {
    const n = JSON.parse(reply).delivered;
    return Number.isInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

function publish(cfg, session, payload, onDelivered) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("curl", ["-K", "-"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    let reply = "";
    child.stdout.on("data", (d) => {
      if (reply.length < REPLY_MAX) reply += d;
    });
    const timer = setTimeout(() => child.kill(), (RELAY_TIMEOUT_S + 1) * 1000);
    child.on("error", () => resolve(false));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) onDelivered(deliveredFrom(reply));
      resolve(code === 0);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(curlConfig(cfg, JSON.stringify({ session, payload: forRelay(payload, cfg) })));
  });
}

async function postLocal(body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LOCAL_TIMEOUT_MS);
  try {
    const res = await fetch(STATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false; // AETHER not running or slow: never disturb Claude
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `send(payload, session)`: one presence update, to the relay or the local app.
 * `listeners`: how many AETHER windows the last relay publish reached (null: unknown).
 */
export function makeTransport({ env = process.env, configFile = RELAY_CONFIG } = {}) {
  const relay = relayConfig(env, configFile);
  const transport = {
    mode: relay ? "relay" : "local",
    listeners: null,
    send(payload, session) {
      const key = sessionKey(session);
      if (!relay) return postLocal({ ...payload, session: `local:${key}` });
      return publish(relay, key, payload, (n) => {
        transport.listeners = n;
      });
    },
  };
  return transport;
}
