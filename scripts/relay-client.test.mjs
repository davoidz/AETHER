// Tests for the cloud side of AETHER: transport (local or relay) and the transcript watcher.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { curlConfig, deliveredFrom, forRelay, relayConfig, sessionKey } from "./aether-transport.mjs";
import { coalesce, eventsFrom, newestTranscript, readEntries, takeLock } from "./aether-watch.mjs";

const dir = mkdtempSync(join(tmpdir(), "aether-test-"));

test("relay config comes from the environment or the file, and must be an http(s) origin", () => {
  assert.equal(relayConfig({}, join(dir, "missing.json")), null);
  assert.deepEqual(relayConfig({ AETHER_RELAY_URL: "https://r.example.dev/" }), {
    url: "https://r.example.dev",
    token: "",
    words: false,
  });
  const file = join(dir, "relay.json");
  writeFileSync(file, JSON.stringify({ url: "https://r.example.dev", words: true }));
  assert.equal(relayConfig({}, file).words, true);
  assert.equal(relayConfig({ AETHER_RELAY_URL: "https://r.example.dev/path?x" }), null);
  assert.equal(relayConfig({ AETHER_RELAY_URL: "file:///etc/passwd" }), null);
  assert.equal(relayConfig({ AETHER_RELAY_URL: "http://r.example.dev" }), null, "no token in clear over a network");
  assert.equal(relayConfig({ AETHER_RELAY_URL: "http://127.0.0.1:8787" }).url, "http://127.0.0.1:8787");
});

test("only derived signals leave through the relay", () => {
  const p = { state: "executing", label: "Bash: deploy to prod --force", words: ["secretproject"], body: { mind: "probe" } };
  assert.deepEqual(forRelay(p), { state: "executing", label: "Bash", body: { mind: "probe" } });
  assert.deepEqual(forRelay(p, { words: true }).words, ["secretproject"]);
  assert.equal(sessionKey("cse_01AbC/../x!"), "cse01AbCx");
  assert.equal(sessionKey(""), "default");
  assert.equal(deliveredFrom('{"ok":true,"delivered":2}'), 2);
  assert.equal(deliveredFrom("<html>"), null);
});

test("curl config escapes the body and keeps the token off the command line", () => {
  const body = JSON.stringify({ session: "s", payload: { label: 'say "hi" \\ there' } });
  const withToken = curlConfig({ url: "https://r.example.dev", token: "t0k" }, body, {});
  assert.match(withToken, /^url = "https:\/\/r\.example\.dev\/v1\/publish"$/m);
  assert.match(withToken, /^header = "Authorization: Bearer t0k"$/m);
  // curl unquotes the value back to exactly the JSON body
  const quoted = withToken.match(/^data-binary = "(.*)"$/m)[1];
  assert.equal(quoted.replace(/\\(.)/g, (_, c) => (c === "n" ? "\n" : c)), body);
  const proxied = curlConfig({ url: "https://r.example.dev", token: "" }, body, { SSL_CERT_FILE: "/root/.ccr/ca.crt" });
  assert.doesNotMatch(proxied, /Authorization/); // the environment's network secret adds it
  assert.match(proxied, /^cacert = "\/root\/\.ccr\/ca\.crt"$/m);
});

test("transcript entries become the events a hook would have seen", () => {
  const ids = new Map();
  const ev = (e) => eventsFrom(e, ids).events.map((x) => `${x.hook_event_name}:${x.tool_name ?? ""}`);
  assert.deepEqual(ev({ type: "user", message: { content: "do the thing" } }), ["UserPromptSubmit:"]);
  assert.deepEqual(ev({ type: "user", isMeta: true, message: { content: "reminder" } }), []);
  assert.deepEqual(ev({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: "x", name: "Read" }] } }), []);
  const think = eventsFrom({ type: "assistant", message: { content: [{ type: "thinking", thinking: "A or B?" }] } }, ids);
  assert.equal(think.kind, "request");
  assert.equal(think.thought, "A or B?");
  assert.deepEqual(
    ev({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Grep", input: { pattern: "x" } }, { type: "tool_use", id: "t2", name: "WebSearch" }] } }),
    ["PreToolUse:Grep", "PreToolUse:WebSearch"],
  );
  assert.deepEqual(
    ev({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }, { type: "tool_result", tool_use_id: "t2", is_error: true }] } }),
    ["PostToolUse:Grep", "PostToolUseFailure:WebSearch"],
  );
  ev({ type: "assistant", message: { content: [{ type: "tool_use", id: "f", name: "mcp__hearthbot__no_reply_needed" }] } });
  assert.deepEqual(ev({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "f" }] } }), [
    "PostToolUse:mcp__hearthbot__no_reply_needed",
    "Stop:",
  ]);
  assert.deepEqual(ev({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }), ["Stop:"]);
  assert.equal(eventsFrom({ type: "api-request" }, ids).kind, "request");
  assert.equal(eventsFrom({ type: "attachment" }, ids).kind, null);
});

test("one tick's payloads merge into one; delayed ones follow", () => {
  const out = coalesce([
    { state: "executing", body: { lean: 1 }, gesture: "scan", voices: [{ id: "a" }] },
    { state: "thinking", body: { depth: 0.5 }, gesture: "spark", words: ["x", "y"] },
    { delay: 2500, state: "idle" },
    { words: ["y", "z"] },
  ]);
  assert.deepEqual(out, [
    { state: "thinking", voices: [{ id: "a" }], body: { lean: 1, depth: 0.5 }, gesture: "scan", words: ["x", "y", "z"] },
    { delay: 2500, state: "idle" },
  ]);
  assert.deepEqual(coalesce([{ state: "idle" }]), [{ state: "idle" }]);
});

test("only complete lines are read, and the newest fresh transcript is followed", () => {
  const root = join(dir, "projects");
  mkdirSync(join(root, "-home-user"), { recursive: true });
  const live = join(root, "-home-user", "live.jsonl");
  const old = join(root, "-home-user", "old.jsonl");
  writeFileSync(old, "{}\n");
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(old, longAgo, longAgo);
  writeFileSync(live, '{"type":"user"}\n{"type":"assis');
  assert.equal(newestTranscript(root), live);
  let r = readEntries(live, 0);
  assert.equal(r.entries.length, 1);
  appendFileSync(live, 'tant"}\nnot json\n');
  r = readEntries(live, r.offset);
  assert.deepEqual(r.entries, [{ type: "assistant" }]);
  assert.equal(newestTranscript(join(dir, "nowhere")), null);
});

test("only one watcher holds the lock; a dead watcher's lock is taken over", () => {
  const lock = join(dir, "watch.pid");
  assert.equal(takeLock(lock), true);
  assert.equal(readFileSync(lock, "utf8"), String(process.pid));
  assert.equal(takeLock(lock), true, "re-taking our own lock is fine");
  writeFileSync(lock, "999999"); // no such process
  assert.equal(takeLock(lock), true);
  writeFileSync(lock, ""); // another watcher is writing its pid right now
  assert.equal(takeLock(lock), false);
  assert.equal(takeLock(lock, Date.now() + 60000), true, "an empty lock that stays empty is stale");
});
