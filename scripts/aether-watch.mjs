#!/usr/bin/env node
// Transcript watcher: expresses a Claude Code session in AETHER without hooks.
//
// Cloud threads in a Claude project don't run hooks, but Claude Code still writes the
// session's transcript inside the container. This watcher follows the newest transcript,
// turns each entry into the event a hook would have seen (prompt, tool start, tool end,
// stop), and sends the same derived signals claude-hook.mjs sends: states, verbs, posture
// and voices. Only those derived signals leave the machine (see aether-transport.mjs).
//
// Started once per machine by ~/.aether/start.sh (installed by cloud-setup.sh).
//   node aether-watch.mjs --run            watch and send
//   node aether-watch.mjs --run --dry      watch and print what would be sent

import { closeSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTransport } from "./aether-transport.mjs";
import { deliver, respond } from "./claude-hook.mjs";
import { depthFrom, keywords, mindFrom } from "./claude-thoughts.mjs";

export const PID_FILE = join(tmpdir(), "aether-watch.pid");
const ROOT = join(homedir(), ".claude", "projects");
const TICK_MS = 500;
const BEAT_MS = 8000; // refresh AETHER's idle timer while busy
const LONELY_BEAT_MS = 60000; // nobody subscribed to the relay: beat rarely, to save the free quota
const STICK_MS = 60000; // keep following a transcript written this recently, even if another is newer
const LOCK_GRACE_MS = 5000; // a lock file this young may still be getting its pid written
const QUIET_MS = 9000; // no new entry for this long while busy: the mind slowly evolves
const READ_MAX = 512 * 1024;
const FRESH_MS = 30 * 60 * 1000; // a transcript untouched this long is not a live session
const EXIT_AFTER_MS = 3 * 60 * 60 * 1000;
const RECENT_WORDS = 40;
const WORDS_MAX = 8;

/** How long a silence means the turn is over, by what the transcript showed last. */
export const STOP_AFTER_MS = {
  tool_use: 15 * 60_000, // a tool is running (builds, tests)
  request: 5 * 60_000, // the model is generating
  prompt: 5 * 60_000,
  tool_result: 45_000, // the next request normally follows within seconds
  text: 15_000,
};
const DEFAULT_STOP_MS = 60_000;

// A project thread ends every turn with this tool.
const FINAL_TOOL = /__no_reply_needed$/;

/** The newest transcript modified in the last FRESH_MS, or null. Subagent files are ignored. */
export function newestTranscript(root = ROOT, now = Date.now()) {
  let best = null;
  let bestTime = now - FRESH_MS;
  let dirs = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return null;
  }
  for (const d of dirs) {
    let files = [];
    try {
      files = readdirSync(join(root, d.name)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const path = join(root, d.name, f);
      try {
        const t = statSync(path).mtimeMs;
        if (t > bestTime) {
          best = path;
          bestTime = t;
        }
      } catch {
        // vanished between listing and stat
      }
    }
  }
  return best;
}

/** Complete JSON lines appended since `offset`; a partial last line waits for the next read. */
export function readEntries(path, offset) {
  let fd;
  try {
    const size = statSync(path).size;
    const from = size < offset ? 0 : offset; // truncated or replaced: start over
    if (size === from) return { entries: [], offset: from };
    const len = Math.min(size - from, READ_MAX);
    const buf = Buffer.alloc(len);
    fd = openSync(path, "r");
    readSync(fd, buf, 0, len, from);
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return { entries: [], offset: len === READ_MAX ? from + len : from };
    const entries = [];
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
      try {
        if (line.trim()) entries.push(JSON.parse(line));
      } catch {
        // not JSON: skip
      }
    }
    return { entries, offset: from + end + 1 };
  } catch {
    return { entries: [], offset };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const isToolResult = (b) => b && b.type === "tool_result";

/**
 * Pure: the hook-like events one transcript entry implies, what kind of entry it was
 * (for the stop timer, or null for bookkeeping entries) and any reasoning text.
 * `ids` maps tool_use ids to tool names across entries and is updated here.
 */
export function eventsFrom(entry, ids) {
  const none = { events: [], kind: null, thought: "" };
  if (!entry || entry.isSidechain) return none;
  const m = entry.message || {};
  const blocks = Array.isArray(m.content) ? m.content : [];
  if (entry.type === "assistant") {
    const events = [];
    let thought = "";
    let kind = "text";
    for (const b of blocks) {
      if (b && b.type === "tool_use") {
        ids.set(b.id, b.name);
        events.push({ hook_event_name: "PreToolUse", tool_name: b.name, tool_input: b.input || {}, tool_use_id: b.id });
        kind = "tool_use";
      } else if (b && b.type === "thinking" && typeof b.thinking === "string") {
        thought += b.thinking;
        if (kind === "text") kind = "request"; // more of this response is coming
      }
    }
    if (kind === "text" && m.stop_reason === "end_turn") events.push({ hook_event_name: "Stop" });
    return { events, kind, thought };
  }
  if (entry.type === "user") {
    if (!blocks.some(isToolResult)) {
      if (entry.isMeta) return none;
      return { events: [{ hook_event_name: "UserPromptSubmit" }], kind: "prompt", thought: "" };
    }
    const events = [];
    for (const b of blocks.filter(isToolResult)) {
      const name = ids.get(b.tool_use_id) || "tool";
      ids.delete(b.tool_use_id);
      const event = b.is_error ? "PostToolUseFailure" : "PostToolUse";
      events.push({ hook_event_name: event, tool_name: name, tool_use_id: b.tool_use_id });
      if (FINAL_TOOL.test(name)) events.push({ hook_event_name: "Stop" });
    }
    return { events, kind: "tool_result", thought: "" };
  }
  if (entry.type === "api-request") return { ...none, kind: "request" };
  return none;
}

/** Pure: merges the undelayed payloads of one tick into one; delayed ones follow in order. */
export function coalesce(sends) {
  const now = sends.filter((s) => !s.delay);
  const later = sends.filter((s) => s.delay);
  if (now.length <= 1) return [...now, ...later];
  const merged = now.reduce(
    (acc, s) => ({
      ...acc,
      ...s,
      body: { ...acc.body, ...s.body },
      gesture: acc.gesture ?? s.gesture,
      words: [...acc.words, ...(s.words || [])],
    }),
    { body: {}, gesture: undefined, words: [] },
  );
  const { gesture, words, body, ...rest } = merged;
  return [
    {
      ...rest,
      ...(Object.keys(body).length ? { body } : {}),
      ...(gesture ? { gesture } : {}),
      ...(words.length ? { words: [...new Set(words)].slice(0, WORDS_MAX) } : {}),
    },
    ...later,
  ];
}

/** Whether `pid` is a live aether-watch (where /proc exists to tell; elsewhere, any live pid). */
function isWatcher(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("aether-watch");
  } catch {
    return true;
  }
}

/**
 * Takes the one-watcher-per-machine lock. Created atomically, so two shells starting at the
 * same moment can't both run a watcher; a lock left by a dead watcher is taken over.
 */
export function takeLock(file = PID_FILE, now = Date.now()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") return false;
    }
    let held;
    try {
      held = readFileSync(file, "utf8");
      const pid = Number(held);
      if (pid === process.pid) return true;
      if (pid ? isWatcher(pid) : now - statSync(file).mtimeMs < LOCK_GRACE_MS) return false;
      if (readFileSync(file, "utf8") === held) rmSync(file); // still the stale lock: clear it
    } catch {
      // gone in between: try again
    }
  }
  return false;
}

function releasePid() {
  try {
    if (Number(readFileSync(PID_FILE, "utf8")) === process.pid) rmSync(PID_FILE);
  } catch {
    // already gone
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sizeOf = (p) => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};
const ageOf = (p) => {
  try {
    return Date.now() - statSync(p).mtimeMs;
  } catch {
    return Infinity;
  }
};

/** Follows transcripts until three hours pass with no activity. */
export async function run({ transport = makeTransport(), root = ROOT } = {}) {
  let file = null;
  let session = "default";
  let offset = 0;
  let ids = new Map();
  let lastKind = null;
  let lastActivity = Date.now();
  let lastSent = 0;
  let busy = false;
  let quiet = false;
  let turnStart = Date.now();
  let chars = 0;
  const recent = [];
  const send = async (body) => {
    await transport.send(body, session);
    lastSent = Date.now();
  };

  const thoughtPayload = (text) => {
    chars += text.length;
    const words = keywords(text, new Set(recent.map((w) => w.toLowerCase())));
    recent.push(...words);
    recent.splice(0, Math.max(0, recent.length - RECENT_WORDS));
    const body = { depth: depthFrom(chars, Date.now() - turnStart), mind: mindFrom(text) };
    return { gesture: "spark", body, ...(words.length ? { words } : {}) };
  };

  for (;;) {
    const newest = newestTranscript(root);
    // Two sessions in one container: stay with the one being followed while it is active.
    if (newest && newest !== file && !(file && ageOf(file) < STICK_MS)) {
      if (busy) await deliver(respond({ hook_event_name: "SessionEnd", session_id: session }), send);
      file = newest;
      session = basename(file, ".jsonl");
      offset = sizeOf(file); // follow from now on; don't replay history
      ids = new Map();
      busy = false;
      quiet = false;
      lastKind = null;
    }
    if (file) {
      const read = readEntries(file, offset);
      offset = read.offset;
      const sends = [];
      for (const entry of read.entries) {
        const { events, kind, thought } = eventsFrom(entry, ids);
        if (kind) {
          lastKind = kind;
          lastActivity = Date.now();
          quiet = false;
        }
        for (const ev of events) {
          if (ev.hook_event_name === "UserPromptSubmit") {
            turnStart = Date.now();
            chars = 0;
            recent.length = 0;
          }
          busy = ev.hook_event_name !== "Stop";
          sends.push(...respond({ ...ev, session_id: session, transcript_path: file }));
        }
        if (thought) {
          busy = true;
          sends.push(thoughtPayload(thought));
        }
      }
      if (sends.length) await deliver(coalesce(sends), send);
    }

    const silent = Date.now() - lastActivity;
    if (busy && silent > (STOP_AFTER_MS[lastKind] ?? DEFAULT_STOP_MS)) {
      busy = false;
      await deliver(respond({ hook_event_name: "SessionEnd", session_id: session }), send);
    } else if (busy && !quiet && silent > QUIET_MS) {
      quiet = true;
      await send({ body: { mind: "evolve" } });
    } else if (busy && Date.now() - lastSent > (transport.listeners === 0 ? LONELY_BEAT_MS : BEAT_MS)) {
      await send({ heartbeat: true });
    }
    if (!busy && silent > EXIT_AFTER_MS) return;
    await sleep(TICK_MS);
  }
}

const dryTransport = {
  mode: "dry",
  send: async (payload, session) => {
    process.stdout.write(`${JSON.stringify({ session, payload })}\n`);
  },
};

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly && process.argv.includes("--run")) {
  if (!takeLock()) process.exit(0);
  const rootArg = process.argv.indexOf("--root");
  run({
    transport: process.argv.includes("--dry") ? dryTransport : makeTransport(),
    root: rootArg > 0 ? process.argv[rootArg + 1] : ROOT,
  })
    .catch(() => {})
    .finally(() => {
      releasePid();
      process.exit(0);
    });
}
