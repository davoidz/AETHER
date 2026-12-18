// node --test scripts/
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bodyFrom, classify, emptySignals, gestureFor, record } from "./claude-signals.mjs";
import { depthFrom, keywords, readNewThoughts } from "./claude-thoughts.mjs";

const pre = (tool_name, tool_input = {}) => ({ hook_event_name: "PreToolUse", tool_name, tool_input });

test("classify maps tools to acts, domains and gestures", () => {
  assert.deepEqual(
    (({ kind, domain, pre }) => ({ kind, domain, pre }))(classify("Read", { file_path: "C:/x/src/a.rs" })),
    { kind: "read", domain: "code", pre: "absorb" },
  );
  assert.equal(classify("Edit", { file_path: "/x/README.md" }).domain, "docs");
  assert.equal(classify("Edit", { file_path: "/x/README.md" }).post, "ripple");
  assert.equal(classify("Grep", { pattern: "foo" }).pre, "scan");
  assert.equal(classify("WebSearch", { query: "q" }).domain, "web");
  assert.equal(classify("Agent", { description: "d" }).pre, "bud");
  assert.equal(classify("Skill", { skill: "pdf" }).pre, "bloom");
  assert.equal(classify("mcp__hearthbot__post_message", {}).domain, "voice");
  assert.equal(classify("Write", { file_path: "C:/Users/me/.claude/projects/p/memory/x.md" }).domain, "memory");
  assert.equal(classify("Bash", { command: "ls" }).domain, "system");
});

test("focus is high when edits stay on one file and low when reading widely", () => {
  const t0 = 1_000_000;
  let narrow = emptySignals(t0);
  for (let i = 0; i < 6; i++) narrow = record(narrow, pre("Edit", { file_path: "/a.ts" }), t0 + i * 1000);
  let wide = emptySignals(t0);
  for (let i = 0; i < 6; i++) wide = record(wide, pre("Read", { file_path: `/f${i}.ts` }), t0 + i * 1000);
  const now = t0 + 7000;
  assert.ok(bodyFrom(narrow, now).focus > 0.8, `narrow ${bodyFrom(narrow, now).focus}`);
  assert.ok(bodyFrom(wide, now).focus < 0.3, `wide ${bodyFrom(wide, now).focus}`);
  assert.equal(bodyFrom(wide, now).lean, -0.7);
});

test("tempo rises with call rate; tension rises on failure and decays", () => {
  const t0 = 2_000_000;
  let s = emptySignals(t0);
  for (let i = 0; i < 12; i++) s = record(s, pre("Bash", { command: `c${i}` }), t0 + i * 500);
  assert.equal(bodyFrom(s, t0 + 6000).tempo, 1);
  assert.equal(bodyFrom(s, t0 + 120_000).tempo, 0);
  s = record(s, { hook_event_name: "PostToolUseFailure", tool_name: "Bash" }, t0 + 7000);
  const hot = bodyFrom(s, t0 + 7000).tension;
  const cool = bodyFrom(s, t0 + 127_000).tension;
  assert.ok(hot > 0.4 && cool < 0.05, `${hot} ${cool}`);
});

test("gestures: settle after recovering from a failure, ripple after a write", () => {
  let s = record(emptySignals(0), { hook_event_name: "PostToolUseFailure", tool_name: "Bash" }, 1);
  const ok = { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "/a.ts" } };
  assert.equal(gestureFor(ok, s), "settle");
  s = record(s, ok, 2);
  assert.equal(gestureFor(ok, s), "ripple");
  assert.equal(gestureFor({ hook_event_name: "PostToolUseFailure" }, s), "flinch");
});

test("a new prompt resets the turn and remembers where the transcript ends", () => {
  const s = record(emptySignals(0), { hook_event_name: "UserPromptSubmit", transcript_path: "/t.jsonl" }, 50, 1234);
  assert.equal(s.turnStart, 50);
  assert.equal(s.transcriptOffset, 1234);
  assert.equal(s.transcript, "/t.jsonl");
  assert.deepEqual(s.calls, []);
});

test("keywords pick code-like and repeated terms, skip filler and secrets", () => {
  const w = keywords(
    "I should check the LatticeField spring. The spring settles too fast, so maybe the LatticeField " +
      "needs a softer omega. token sk_live_4f9a8b7c6d5e4f3a2b1c just because.",
  );
  assert.ok(w.includes("LatticeField"), w.join(","));
  assert.ok(w.includes("spring"), w.join(","));
  assert.ok(!w.some((x) => /sk_live/.test(x)), w.join(","));
  assert.ok(!w.includes("should") && !w.includes("maybe"));
  assert.deepEqual(keywords("LatticeField LatticeField", new Set(["latticefield"])), []);
});

test("readNewThoughts tails only new assistant thinking and text", () => {
  const dir = mkdtempSync(join(tmpdir(), "aether-test-"));
  const f = join(dir, "t.jsonl");
  const line = (o) => `${JSON.stringify(o)}\n`;
  writeFileSync(f, line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "old thought" }] } }));
  const { offset } = readNewThoughts(f, 0);
  appendFileSync(f, line({ type: "user", message: { content: [{ type: "text", text: "user words" }] } }));
  appendFileSync(f, line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "fresh idea" }, { type: "tool_use" }] } }));
  appendFileSync(f, '{"type":"assistant","message":{"content":[{"type":"text","text":"partial');
  const next = readNewThoughts(f, offset);
  assert.equal(next.text, "fresh idea");
  assert.equal(readNewThoughts(f, next.offset).text, "");
  assert.equal(readNewThoughts(join(dir, "missing"), 7).offset, 7);
  rmSync(dir, { recursive: true, force: true });
});

test("depth grows with reasoning volume and time, capped at 1", () => {
  assert.equal(depthFrom(0, 0), 0.2);
  assert.ok(depthFrom(4000, 60_000) > 0.4 && depthFrom(4000, 60_000) < 0.6);
  assert.ok(depthFrom(20_000, 600_000) > depthFrom(4000, 60_000));
  assert.equal(depthFrom(1e6, 1e9), 1);
});

// ---------------------------------------------------------------- v0.3 movement language
import { mindFor, voicesFrom } from "./claude-signals.mjs";
import { mindFrom } from "./claude-thoughts.mjs";

test("open tool calls become voices, and leave when they finish", () => {
  const at = (id, tool_name, tool_input = {}) => ({ hook_event_name: "PreToolUse", tool_use_id: id, tool_name, tool_input });
  let s = emptySignals(0);
  s = record(s, at("a", "Grep", { pattern: "x" }), 1);
  s = record(s, at("b", "WebSearch", { query: "q" }), 2);
  s = record(s, at("c", "Agent", { description: "d" }), 3);
  assert.deepEqual(voicesFrom(s).map((v) => v.verb), ["probe", "explore", "lead"]);
  assert.equal(voicesFrom(s)[2].delegated, true);
  s = record(s, { hook_event_name: "PostToolUse", tool_use_id: "b", tool_name: "WebSearch" }, 4);
  s = record(s, { hook_event_name: "PostToolUseFailure", tool_use_id: "a", tool_name: "Grep" }, 5);
  assert.deepEqual(voicesFrom(s).map((v) => v.id), ["c"]);
  assert.equal(record(s, { hook_event_name: "UserPromptSubmit" }, 6).open.length, 0);
});

test("writes grow, reads follow, and old open calls expire", () => {
  let s = record(emptySignals(0), pre("Edit", { file_path: "/a.ts" }), 1);
  assert.equal(voicesFrom(s)[0].verb, "grow");
  s = record(s, pre("Read", { file_path: "/b.md" }), 2);
  assert.equal(voicesFrom(s)[1].verb, "follow");
  s = record(s, { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "/a.ts" } }, 3);
  assert.deepEqual(voicesFrom(s).map((v) => v.verb), ["follow"]); // closed without an id
  s = record(s, pre("Bash", { command: "x" }), 20 * 60 * 1000);
  assert.deepEqual(voicesFrom(s).map((v) => v.verb), ["probe"]);
});

test("the mind's verb follows the event and the reasoning", () => {
  assert.equal(mindFor("UserPromptSubmit"), "coalesce");
  assert.equal(mindFor("PostToolUseFailure"), "scatter");
  assert.equal(mindFor("Stop"), "rest");
  assert.equal(mindFor("Notification"), "hold");
  assert.equal(mindFor("PreToolUse"), null);
  assert.equal(mindFrom("Should I use A or B? Either could work, or maybe a third option."), "deduce");
  assert.equal(mindFrom("So the plan is settled, therefore I decided on A."), "coalesce");
  assert.equal(mindFrom("Let me check the log and verify, then test it."), "probe");
  assert.equal(mindFrom("Hmm."), "evolve");
});
