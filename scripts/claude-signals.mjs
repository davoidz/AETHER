// Body-language signals for the Claude Code hook (AETHER v0.2).
//
// Each hook runs as its own short-lived process, so the rhythm of the work
// (recent tool calls, failures, success streak) lives in a small JSON file in
// the temp folder. From it we derive continuous posture dials and one-shot
// gestures; see docs/BODY-LANGUAGE.md for the vocabulary.

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SIGNALS_FILE = join(tmpdir(), "aether-claude-signals.json");

const WINDOW_MS = 45_000; // "recent" for tempo
const FOCUS_SPAN = 8; // last N calls considered for focus
const MAX_CALLS = 24;
const FAIL_DECAY_MS = 40_000;

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const round = (v) => Math.round(v * 100) / 100;

const EXT_DOMAIN = new Map(
  Object.entries({
    code: "ts tsx js jsx mjs cjs rs py go java kt c cc cpp h hpp cs rb php swift sh bash ps1 psm1 lua zig vue svelte",
    docs: "md mdx txt rst adoc org",
    design: "css scss sass less html htm svg png jpg jpeg gif webp ico blend fig glb gltf",
    data: "json jsonl csv tsv sql yaml yml toml xml ini lock parquet",
  }).flatMap(([domain, exts]) => exts.split(" ").map((e) => [e, domain])),
);

function domainOfPath(p) {
  const s = String(p || "").toLowerCase();
  if (/[\\/](memory|\.claude[\\/]projects)[\\/]/.test(s)) return "memory";
  const ext = s.split(/[\\/]/).pop().split(".").pop();
  return EXT_DOMAIN.get(ext) || null;
}

// v0.3: the way of moving each kind of act is expressed with (docs/MOVEMENT-LANGUAGE.md)
const VERB_OF = {
  read: "follow", // tracing a path through someone else's text
  search: "probe", // reaching out to test where something is
  write: "grow", // building outward
  run: "probe", // trying it and seeing what comes back
  web: "explore", // ranging wide
  delegate: "lead", // setting off and having others fall in
  skill: "coalesce", // gathering know-how into form
  talk: "weave", // drawing the threads together for you
  other: "explore",
};
const verbOf = (c) => (c.domain === "design" && c.kind === "other" ? "grow" : VERB_OF[c.kind] || "explore");
const MAX_OPEN = 6;
const OPEN_MAX_AGE_MS = 15 * 60 * 1000;

const strip = (name) => String(name || "").replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "");

/**
 * What kind of act a tool call is. kind: read | search | write | run | web |
 * delegate | skill | talk | other. Also the domain it touches, the target (for
 * focus), the lean (-1 taking in .. +1 giving out), and its gestures.
 */
export function classify(toolName, input = {}) {
  const name = String(toolName || "");
  const short = strip(name);
  const path = input.file_path || input.notebook_path || input.path || "";
  const pathDomain = domainOfPath(path || input.pattern || input.glob);
  const base = { target: path || input.pattern || input.command || short, pre: null, post: null };

  if (name === "Read" || name === "NotebookRead")
    return { ...base, kind: "read", domain: pathDomain || "code", lean: -0.7, pre: "absorb" };
  if (name === "Grep" || name === "Glob")
    return { ...base, kind: "search", domain: pathDomain || "code", lean: -0.6, pre: "scan" };
  if (name === "Write" || name === "Edit" || name === "MultiEdit" || name === "NotebookEdit")
    return { ...base, kind: "write", domain: pathDomain || "code", lean: 0.8, post: "ripple" };
  if (name === "Bash" || name === "PowerShell")
    return { ...base, kind: "run", domain: "system", lean: 0.2 };
  if (name === "WebSearch" || name === "WebFetch" || /browser|chrome/i.test(name))
    return { ...base, kind: "web", domain: "web", lean: -0.6, pre: "scan", target: input.query || input.url || short };
  if (name === "Agent" || name === "Task")
    return { ...base, kind: "delegate", domain: "agent", lean: 0.3, pre: "bud", target: input.description || short };
  if (name === "Skill")
    return { ...base, kind: "skill", domain: "agent", lean: 0, pre: "bloom", target: input.skill || short };
  if (/post_message|post_widget|SendUserFile|send_message|PushNotification/.test(name))
    return { ...base, kind: "talk", domain: "voice", lean: 0.8, target: short };
  if (/blender|figma|canva|excalidraw|design/i.test(name))
    return { ...base, kind: "other", domain: "design", lean: 0.3, target: short };
  if (name.startsWith("mcp__"))
    return { ...base, kind: "other", domain: "data", lean: -0.2, pre: "scan", target: short };
  return { ...base, kind: "other", domain: null, lean: 0 };
}

export function emptySignals(now = Date.now()) {
  return { turnStart: now, calls: [], open: [], failures: [], streak: 0, transcript: null, transcriptOffset: 0 };
}

/**
 * Read the signal state. A missing file means a fresh start; any other failure
 * (for example the file being swapped by a parallel hook on Windows) is retried,
 * then reported as null so callers skip this update rather than wipe the state.
 */
export function loadSignals(file = SIGNALS_FILE) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const s = JSON.parse(readFileSync(file, "utf8"));
      return s && Array.isArray(s.calls) ? s : emptySignals();
    } catch (err) {
      if (err && err.code === "ENOENT") return emptySignals();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); // brief pause before retrying
    }
  }
  return null;
}

export function saveSignals(s, file = SIGNALS_FILE) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, file); // atomic swap: parallel hooks never read half a file
  } catch {
    rmSync(tmp, { force: true }); // best-effort; never leave temp files behind
  }
}

/** Pure: fold one hook event into the signal state. Returns a new object. */
export function record(s, payload, now = Date.now(), transcriptSize = 0) {
  const session = payload.session_id ? String(payload.session_id).slice(0, 64) : s.session;
  return { ...recordEvent(s, payload, now, transcriptSize), ...(session ? { session } : {}) };
}

function recordEvent(s, payload, now, transcriptSize) {
  const event = payload.hook_event_name;
  const transcript = payload.transcript_path || s.transcript;
  if (event === "UserPromptSubmit") {
    // new turn: keep the transcript offset at the current end so only new thoughts are read
    return { ...emptySignals(now), transcript, transcriptOffset: transcriptSize };
  }
  const c = classify(payload.tool_name, payload.tool_input);
  const open = (s.open || []).filter((o) => now - o.t < OPEN_MAX_AGE_MS);
  const id = String(payload.tool_use_id || "").slice(0, 40);
  if (event === "PreToolUse") {
    const call = { t: now, kind: c.kind, domain: c.domain, target: String(c.target).slice(0, 200), lean: c.lean };
    const act = { id: id || `t${now}`, verb: verbOf(c), delegated: c.kind === "delegate", t: now };
    return { ...s, transcript, calls: [...s.calls, call].slice(-MAX_CALLS), open: [...open, act].slice(-MAX_OPEN) };
  }
  // a finished call leaves the body; without an id, the oldest open call of that kind does
  const close = () => {
    if (id) return open.filter((o) => o.id !== id);
    const i = open.findIndex((o) => o.verb === verbOf(c));
    return i < 0 ? open : [...open.slice(0, i), ...open.slice(i + 1)];
  };
  if (event === "PostToolUseFailure") return { ...s, transcript, open: close(), failures: [...s.failures, now].slice(-8), streak: 0 };
  if (event === "PostToolUse") return { ...s, transcript, open: close(), streak: s.streak + 1 };
  return { ...s, transcript };
}

/** Pure: the posture dials implied by the signal state. */
export function bodyFrom(s, now = Date.now()) {
  const calls = s.calls;
  const recent = calls.filter((c) => now - c.t < WINDOW_MS);
  const span = calls.slice(-FOCUS_SPAN);
  const last = calls[calls.length - 1];

  const tempo = clamp01(recent.length / 12);
  let focus = 0.5;
  if (span.length >= 2) {
    const distinct = new Set(span.map((c) => c.target)).size;
    const narrow = 1 - (distinct - 1) / (FOCUS_SPAN - 1);
    const writing = span.filter((c) => c.kind === "write").length / span.length;
    const exploring = span.filter((c) => c.kind === "read" || c.kind === "search" || c.kind === "web").length / span.length;
    focus = clamp01(0.6 * narrow + 0.3 * writing + 0.25 - 0.25 * exploring);
  }
  const tension = clamp01(s.failures.reduce((a, t) => a + 0.45 * Math.exp(-(now - t) / FAIL_DECAY_MS), 0));
  const confidence = clamp01(0.45 + 0.07 * s.streak - 0.4 * tension);
  const body = { focus, tempo, tension, confidence, lean: last ? last.lean : 0 };
  const rounded = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, round(v)]));
  return { ...rounded, domain: (last && last.domain) || "none" };
}

/** v0.3: what is going on at once, for AETHER's voices. Most recent three. */
export function voicesFrom(s) {
  return (s.open || []).slice(-3).map((o) => ({ id: o.id, verb: o.verb, ...(o.delegated ? { delegated: true, weight: 0.25 } : {}) }));
}

/** v0.3: the mind's own verb implied by this event, or null to leave it to the thought reader. */
export function mindFor(event) {
  if (event === "UserPromptSubmit") return "coalesce"; // gathering attention around a new ask
  if (event === "PostToolUseFailure") return "scatter";
  if (event === "Notification") return "hold"; // waiting on you, attentive
  if (event === "Stop" || event === "SessionEnd" || event === "StopFailure") return "rest";
  return null;
}

/** Gesture for this hook event, or null. */
export function gestureFor(payload, before) {
  const event = payload.hook_event_name;
  const c = classify(payload.tool_name, payload.tool_input);
  if (event === "PreToolUse") return c.pre;
  if (event === "PostToolUseFailure") return "flinch";
  if (event === "PostToolUse") {
    const recovered = before.failures.length > 0 && before.streak === 0;
    return recovered ? "settle" : c.post;
  }
  if (event === "UserPromptSubmit") return "spark";
  return null;
}
