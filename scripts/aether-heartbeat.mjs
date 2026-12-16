#!/usr/bin/env node
// Background heartbeat for the Claude Code hook. Holds AETHER's current state
// while Claude is busy, so a long stretch of thinking with no tool calls does
// not trip the app's idle timeout.
//
// Started (detached) by claude-hook.mjs. Runs while the busy marker exists and
// was touched recently; exits when the marker is removed (turn ended), goes
// stale, or AETHER cannot be reached.

import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const BUSY_FILE = join(tmpdir(), "aether-claude-busy");
export const PID_FILE = join(tmpdir(), "aether-claude-heartbeat.pid");

const PORT = Number(process.env.AETHER_PORT || 9420);
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const BEAT_MS = 5000;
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

async function run() {
  writeFileSync(PID_FILE, String(process.pid));
  let ws = null;
  let fails = 0;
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
    if (ws) ws.send(JSON.stringify({ heartbeat: true }));
    await new Promise((r) => setTimeout(r, BEAT_MS));
  }
  try {
    ws?.close();
  } catch {
    // ignore
  }
  shutdown(0);
}

if (process.argv.includes("--run")) {
  run().catch(() => shutdown(0));
}
