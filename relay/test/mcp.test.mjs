import assert from "node:assert/strict";
import test from "node:test";
import { TOOL, chatSession, handleRpc, parsePulse } from "../src/mcp.js";

function harness() {
  const pulses = [];
  return {
    pulses,
    ctx: {
      pulse: async (v) => {
        pulses.push(v);
        return 1;
      },
      newSessionId: () => "11111111-2222-3333-4444-555555555555",
    },
  };
}

const call = (args, id = 3) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "aether_pulse", arguments: args } });

test("initialize negotiates a version and issues a session id", async () => {
  const { ctx } = harness();
  const out = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, ctx);
  assert.equal(out.body.result.protocolVersion, "2025-06-18");
  assert.deepEqual(out.body.result.capabilities, { tools: { listChanged: false } });
  assert.match(out.body.result.instructions, /aether_pulse/);
  assert.equal(out.sessionId, "11111111-2222-3333-4444-555555555555");
  const old = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }, ctx);
  assert.equal(old.body.result.protocolVersion, "2025-11-25");
});

test("notifications and client responses get no body", async () => {
  const { ctx } = harness();
  assert.equal((await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx)).body, null);
  assert.equal((await handleRpc({ jsonrpc: "2.0", id: 9, result: {} }, ctx)).body, null);
});

test("tools/list offers only aether_pulse; unknown methods and tools are errors", async () => {
  const { ctx } = harness();
  const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx);
  assert.deepEqual(list.body.result.tools.map((t) => t.name), ["aether_pulse"]);
  assert.equal((await handleRpc({ jsonrpc: "2.0", id: 2, method: "resources/list" }, ctx)).body.error.code, -32601);
  const bad = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rm" } }, ctx);
  assert.equal(bad.body.error.code, -32602);
  assert.equal((await handleRpc([], ctx)).body.error.code, -32600);
  assert.equal((await handleRpc({ id: 1, method: "ping" }, ctx)).body.error.code, -32600);
});

test("a pulse maps to an AETHER update and holds", async () => {
  const { ctx, pulses } = harness();
  const out = await handleRpc(call({ state: "working", verb: "probe", domain: "web", focus: 0.333, expect_seconds: 20 }), ctx);
  assert.deepEqual(out.body.result.content, [{ type: "text", text: "ok" }]);
  assert.deepEqual(pulses[0], {
    payload: { state: "executing", label: "chat", body: { focus: 0.33, domain: "web", mind: "probe", lean: -0.3 } },
    holdMs: 20_000,
  });
});

test("defaults: verb and hold come from the state; done releases at once", () => {
  assert.equal(parsePulse({ state: "speaking" }).value.payload.body.mind, "weave");
  assert.equal(parsePulse({ state: "speaking" }).value.holdMs, 30_000);
  assert.equal(parsePulse({ state: "thinking" }).value.payload.body.mind, "deduce");
  const done = parsePulse({ state: "done", expect_seconds: 50 }).value;
  assert.equal(done.payload.state, "idle");
  assert.equal(done.payload.body.mind, "rest");
  assert.equal(done.holdMs, 0);
});

test("only the schema's enums and numbers get through", async () => {
  assert.match(parsePulse({ state: "panic" }).error, /state/);
  assert.match(parsePulse({ state: "working", verb: "rest" }).error, /verb/);
  assert.match(parsePulse({ state: "working", domain: "secrets" }).error, /domain/);
  assert.match(parsePulse({ state: "working", tension: 2 }).error, /tension/);
  assert.match(parsePulse({ state: "working", focus: "high" }).error, /focus/);
  assert.match(parsePulse({ state: "working", expect_seconds: 500 }).error, /expect_seconds/);
  assert.match(parsePulse({ state: "working", note: "the user's password is" }).error, /unknown argument: note/);
  assert.match(parsePulse([]).error, /object/);
  const { ctx, pulses } = harness();
  const out = await handleRpc(call({ state: "working", words: ["x"] }), ctx);
  assert.equal(out.body.result.isError, true);
  assert.equal(pulses.length, 0);
  assert.deepEqual(TOOL.inputSchema.required, ["state"]);
});

test("a closed AETHER still answers ok, so the model doesn't retry", async () => {
  const out = await handleRpc(call({ state: "thinking" }), { pulse: async () => 0, newSessionId: () => "x" });
  assert.match(out.body.result.content[0].text, /^ok/);
  assert.equal(out.body.result.isError, undefined);
});

test("chat session names are short and safe", () => {
  assert.equal(chatSession("11111111-2222-3333-4444-555555555555"), "chat-111111112222");
  assert.equal(chatSession("../evil:local"), "chat-evillocal");
  assert.equal(chatSession(null), "chat");
});
