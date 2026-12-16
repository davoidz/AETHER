#!/usr/bin/env node
// Claude Code hook -> AETHER presence window.
// Reads the hook payload on stdin and POSTs a matching state to the local
// AETHER API. Never blocks Claude: any failure (app not running, bad input)
// exits 0 silently, and requests time out after a short delay.
//
// Register in ~/.claude/settings.json for: UserPromptSubmit, PreToolUse,
// PostToolUse, PostToolUseFailure, Notification, Stop, StopFailure, SessionEnd.

import { spawn } from "node:child_process";
import { rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BUSY_FILE, heartbeatRunning } from "./aether-heartbeat.mjs";
import { bodyFrom, emptySignals, gestureFor, loadSignals, mindFor, record, saveSignals, voicesFrom } from "./claude-signals.mjs";

const HEARTBEAT_SCRIPT = fileURLToPath(new URL("./aether-heartbeat.mjs", import.meta.url));
const END_EVENTS = new Set(["Stop", "StopFailure", "SessionEnd"]);

const PORT = Number(process.env.AETHER_PORT || 9420);
const STATE_URL = `http://127.0.0.1:${PORT}/state`;
const TIMEOUT_MS = 600;
const SPEAK_MS = 2500;
const LABEL_MAX = 48;

const clip = (s) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > LABEL_MAX ? `${t.slice(0, LABEL_MAX - 1)}…` : t;
};

function toolDetail(name, input = {}) {
  switch (name) {
    case "Bash":
    case "PowerShell":
      return input.description || input.command;
    case "Read":
    case "Write":
    case "Edit":
      return String(input.file_path || "").split(/[\\/]/).pop();
    case "Grep":
    case "Glob":
      return input.pattern;
    case "WebSearch":
      return input.query;
    default:
      return "";
  }
}

function toolLabel(payload) {
  const name = String(payload.tool_name || "tool").replace(/^mcp__[^_]+__/, "");
  const detail = toolDetail(payload.tool_name, payload.tool_input);
  return clip(detail ? `${name}: ${detail}` : name);
}

// Maps a hook event to the AETHER payload(s) to send, in order.
export function stateFor(payload) {
  switch (payload.hook_event_name) {
    case "UserPromptSubmit":
      return [{ state: "thinking", intensity: 0.55, label: "Thinking…" }];
    case "PreToolUse":
      return [{ state: "executing", intensity: 0.75, label: toolLabel(payload) }];
    case "PostToolUse":
      return [{ state: "thinking", intensity: 0.7, label: "Thinking…" }];
    case "PostToolUseFailure":
      return [{ state: "error", intensity: 0.6, label: clip(`Failed: ${toolLabel(payload)}`) }];
    case "Notification":
      return [{ state: "listening", intensity: 0.5, label: clip(payload.message || "Waiting for you") }];
    case "Stop":
      return [
        { state: "speaking", intensity: 0.6, label: "Done" },
        { delay: SPEAK_MS, state: "idle", intensity: 0.3, label: "" },
      ];
    case "StopFailure":
      return [{ state: "error", intensity: 0.7, label: "Turn failed" }];
    case "SessionEnd":
      return [{ state: "idle", intensity: 0.3, label: "" }];
    default:
      return [];
  }
}

async function post(body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    await fetch(STATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch {
    // AETHER not running or slow: ignore, never disturb Claude.
  } finally {
    clearTimeout(timer);
  }
}

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

// Marks Claude busy (and keeps a heartbeat alive) until the turn ends.
function trackBusy(event) {
  try {
    if (END_EVENTS.has(event)) {
      rmSync(BUSY_FILE, { force: true });
      return;
    }
    writeFileSync(BUSY_FILE, event);
    if (!heartbeatRunning()) {
      spawn(process.execPath, [HEARTBEAT_SCRIPT, "--run"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
    }
  } catch {
    // Heartbeat is best-effort.
  }
}

const REST_BODY = { tempo: 0.15, tension: 0, focus: 0.5, depth: 0.25, lean: 0, domain: "none" };

function sizeOf(path) {
  try {
    return path ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

/** v0.2: fold the event into the rhythm state and add body / gesture to the first payload. */
function withBodyLanguage(payload, sends) {
  if (sends.length === 0) return sends;
  const event = payload.hook_event_name;
  const loaded = loadSignals();
  const before = loaded ?? emptySignals();
  const after = record(before, payload, Date.now(), sizeOf(payload.transcript_path));
  if (loaded) saveSignals(after); // unreadable state: show this event, but don't overwrite the rhythm
  const gesture = gestureFor(payload, before);
  const body = END_EVENTS.has(event)
    ? REST_BODY
    : { ...bodyFrom(after), ...(event === "UserPromptSubmit" ? { depth: 0.2 } : {}) };
  const mind = mindFor(event);
  const voices = END_EVENTS.has(event) ? [] : voicesFrom(after);
  const [first, ...rest] = sends;
  return [{ ...first, body: mind ? { ...body, mind } : body, voices, ...(gesture ? { gesture } : {}) }, ...rest];
}

async function main() {
  let payload;
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    return;
  }
  trackBusy(payload.hook_event_name);
  let sends = stateFor(payload);
  try {
    sends = withBodyLanguage(payload, sends);
  } catch {
    // body language is an extra: fall back to plain states
  }
  for (const { delay, ...body } of sends) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    await post(body);
  }
}

main().finally(() => process.exit(0));
