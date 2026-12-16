#!/usr/bin/env node
// Background heartbeat for the Claude Code hook. Holds AETHER's current state
// while Claude is busy, so a long stretch of thinking with no tool calls does
// not trip the app's idle timeout.
//
// Started (detached) by claude-hook.mjs. Runs while the busy marker exists and
// was touched recently; exits when the marker is removed (turn ended), goes
// stale, or AETHER cannot be reached.
//
// v0.2: it also tails the transcript for new reasoning, and sends a few key
// terms from each new thought (plus a "spark" and the current depth), so the
// presence shows what Claude is thinking about while it thinks.

import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey } from "./aether-transport.mjs";
import { loadSignals } from "./claude-signals.mjs";
import { depthFrom, keywords, mindFrom, readNewThoughts } from "./claude-thoughts.mjs";

export const BUSY_FILE = join(tmpdir(), "aether-claude-busy");
export const PID_FILE = join(tmpdir(), "aether-claude-heartbeat.pid");

const PORT = Number(process.env.AETHER_PORT || 9420);
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const TICK_MS = 2000; // how often to look for new thoughts
const BEAT_MS = 5000; // how often to refresh the idle timer when nothing else is sent
const RECENT_WORDS = 40; // don't repeat a word shown in the last N
const QUIET_MS = 9000; // no new thought for this long while busy: the mind is slowly evolving
const MAX_SILENCE_MS = 10 * 60 * 1000; // stop if no hook event for 10 min
const MAX_CONNECT_FAILS = 3;

export function heartbeatRunning() {
  try {
    const pid = Number(readFileSync(PID_FILE, "utf8"));
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function busy() {
  if (!existsSync(BUSY_FILE)) return false;
  return Date.now() - statSync(BUSY_FILE).mtimeMs < MAX_SILENCE_MS;
}

function connect() {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_URL);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => resolve(null);
  });
}

function shutdown(code = 0) {
  try {
    if (Number(readFileSync(PID_FILE, "utf8")) === process.pid) rmSync(PID_FILE);
  } catch {
    // already gone
  }
  process.exit(code);
}

/** Follows the transcript across turns; returns the message to send, or null. */
function thoughtReader() {
  let turn = 0;
  let offset = 0;
  let chars = 0;
  let lastThought = Date.now();
  let quiet = false;
  const recent = [];
  return () => {
    const s = loadSignals();
    if (!s || !s.transcript) return null;
    if (s.turnStart !== turn) {
      turn = s.turnStart;
      offset = s.transcriptOffset || 0;
      chars = 0;
      recent.length = 0;
      lastThought = Date.now();
      quiet = false;
    }
    const next = readNewThoughts(s.transcript, offset);
    offset = next.offset;
    if (!next.text) {
      if (!quiet && Date.now() - lastThought > QUIET_MS) {
        quiet = true;
        return { body: { mind: "evolve" } };
      }
      return null;
    }
    lastThought = Date.now();
    quiet = false;
    chars += next.text.length;
    const words = keywords(next.text, new Set(recent.map((w) => w.toLowerCase())));
    recent.push(...words);
    recent.splice(0, Math.max(0, recent.length - RECENT_WORDS));
    const depth = depthFrom(chars, Date.now() - turn);
    return { gesture: "spark", body: { depth, mind: mindFrom(next.text) }, ...(words.length ? { words } : {}) };
  };
}

async function run() {
  writeFileSync(PID_FILE, String(process.pid));
  let ws = null;
  let fails = 0;
  let lastSent = 0;
  const nextThought = thoughtReader();
  while (busy()) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      ws = await connect();
      if (!ws) {
        fails += 1;
        if (fails >= MAX_CONNECT_FAILS) break;
      } else {
        fails = 0;
      }
    }
    if (ws) {
      const thought = nextThought();
      if (thought || Date.now() - lastSent >= BEAT_MS) {
        const session = `local:${sessionKey(loadSignals()?.session)}`;
        ws.send(JSON.stringify({ ...(thought ?? { heartbeat: true }), session }));
        lastSent = Date.now();
      }
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
  try {
    ws?.close();
  } catch {
    // ignore
  }
  shutdown(0);
}

// Only when started as a script: claude-hook.mjs and aether-watch.mjs import this module.
const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly && process.argv.includes("--run")) {
  run().catch(() => shutdown(0));
}
