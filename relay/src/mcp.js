// AETHER as a remote MCP server, so Claude chats (claude.ai, the desktop and mobile apps) can
// move it too. Chats have no hooks, so the chat's model reports its own state by calling one
// tool, aether_pulse. Pure JSON-RPC handling, kept free of Workers-only imports so node can
// test it; index.js wires it to the room.
//
// Transport: Streamable HTTP, stateless. Every POST carries one JSON-RPC message and gets one
// JSON reply (no SSE stream). The session id issued on initialize names the chat in AETHER.

export const SERVER_INFO = { name: "aether", title: "AETHER", version: "0.5.0" };
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export const STATES = { thinking: "thinking", working: "executing", speaking: "speaking", done: "idle" };
export const VERBS = ["hold", "explore", "coalesce", "grow", "follow", "lead", "evolve", "deduce", "probe", "weave", "scatter"];
export const DOMAINS = ["code", "docs", "web", "design", "data", "system", "agent", "voice", "memory", "none"];
const DIALS = ["focus", "tension", "depth", "confidence"];

// How long a pulse holds when the caller gives no estimate; the room heartbeats until then.
export const DEFAULT_HOLD_S = { thinking: 45, working: 60, speaking: 30, done: 0 };
export const MAX_HOLD_S = 180;

export const INSTRUCTIONS = `AETHER is a presence window on the user's desktop that shows how you are working.
Call aether_pulse at these moments, without mentioning it in your reply:
- as your first action in each reply: state "thinking";
- before searching, reading, coding or other long work: state "working" with a fitting verb and domain;
- right before you write the answer: state "speaking", with expect_seconds for how long the answer will take to write;
- when you will do nothing more and the reply is short or already written: state "done".
One call per moment is enough. Never retry it, and never let it delay the answer.`;

export const TOOL = {
  name: "aether_pulse",
  title: "AETHER pulse",
  description:
    "Show the user, in the AETHER window on their desktop, what kind of moment this is: " +
    "thinking, working, speaking (about to write the answer) or done. Optional: the way you are " +
    "working (verb), what the work touches (domain), posture dials from 0 to 1, and how many " +
    "seconds this moment should last. Sends no text from the conversation.",
  inputSchema: {
    type: "object",
    properties: {
      state: { type: "string", enum: Object.keys(STATES), description: "The kind of moment." },
      verb: {
        type: "string",
        enum: VERBS,
        description:
          "How you are working: explore (ranging wide), probe (testing), follow (tracing a text), " +
          "deduce (narrowing candidates), grow (building), coalesce (pulling into form), weave " +
          "(drawing threads together for the user), lead (handing work off), evolve (reshaping), " +
          "hold (attentive), scatter (things fell apart).",
      },
      domain: { type: "string", enum: DOMAINS, description: "What the work touches." },
      focus: { type: "number", minimum: 0, maximum: 1, description: "0 scattered, 1 locked on one thing." },
      tension: { type: "number", minimum: 0, maximum: 1, description: "0 at ease, 1 struggling." },
      depth: { type: "number", minimum: 0, maximum: 1, description: "0 surface, 1 deep deliberation." },
      confidence: { type: "number", minimum: 0, maximum: 1, description: "0 unsure, 1 steady." },
      expect_seconds: {
        type: "integer",
        minimum: 1,
        maximum: MAX_HOLD_S,
        description: "How long this moment will last, for example how long the answer takes to write.",
      },
    },
    required: ["state"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

/**
 * Checks aether_pulse arguments. Returns `{ value: { payload, holdMs } }` with the payload in
 * AETHER's update format, or `{ error }`. Unknown keys and out-of-range values are errors, so
 * nothing but the enums and numbers above can reach AETHER.
 */
export function parsePulse(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "arguments must be an object" };
  const allowed = new Set(Object.keys(TOOL.inputSchema.properties));
  const extra = Object.keys(args).find((k) => !allowed.has(k));
  if (extra) return { error: `unknown argument: ${extra}` };
  const { state, verb, domain, expect_seconds: expect } = args;
  if (!Object.hasOwn(STATES, state)) return { error: `state must be one of ${Object.keys(STATES).join(", ")}` };
  if (verb !== undefined && !VERBS.includes(verb)) return { error: `verb must be one of ${VERBS.join(", ")}` };
  if (domain !== undefined && !DOMAINS.includes(domain)) return { error: `domain must be one of ${DOMAINS.join(", ")}` };
  const body = {};
  for (const dial of DIALS) {
    const v = args[dial];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) return { error: `${dial} must be a number from 0 to 1` };
    body[dial] = Math.round(v * 100) / 100;
  }
  if (expect !== undefined && !(Number.isInteger(expect) && expect >= 1 && expect <= MAX_HOLD_S)) {
    return { error: `expect_seconds must be a whole number from 1 to ${MAX_HOLD_S}` };
  }
  if (domain) body.domain = domain;
  // The session's verb comes from body.mind; "done" lets it rest.
  body.mind = state === "done" ? "rest" : verb || (state === "speaking" ? "weave" : state === "thinking" ? "deduce" : "explore");
  body.lean = state === "speaking" ? 0.6 : state === "working" ? -0.3 : 0;
  const payload = { state: STATES[state], body, label: "chat" };
  const holdS = state === "done" ? 0 : expect ?? DEFAULT_HOLD_S[state];
  return { value: { payload, holdMs: holdS * 1000 } };
}

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });

/**
 * Handles one JSON-RPC message. `pulse(value)` applies a parsed pulse and resolves to how many
 * AETHER windows received it. Returns `{ body, sessionId? }`; a null body means 202 Accepted
 * with no content (a notification or a response from the client).
 */
export async function handleRpc(msg, { pulse, newSessionId }) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return { body: rpcError(null, -32600, "invalid request") };
  }
  const { id, method, params } = msg;
  if (method === undefined) return { body: null }; // a response to us; we never ask anything
  if (id === undefined) return { body: null }; // notifications (initialized, cancelled) need no reply

  switch (method) {
    case "initialize": {
      const asked = params && params.protocolVersion;
      const protocolVersion = PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0];
      return {
        body: rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        }),
        sessionId: newSessionId(),
      };
    }
    case "ping":
      return { body: rpcResult(id, {}) };
    case "tools/list":
      return { body: rpcResult(id, { tools: [TOOL] }) };
    case "tools/call": {
      if (!params || params.name !== TOOL.name) return { body: rpcError(id, -32602, `unknown tool: ${params && params.name}`) };
      const parsed = parsePulse(params.arguments ?? {});
      if (parsed.error) {
        return { body: rpcResult(id, { content: [{ type: "text", text: parsed.error }], isError: true }) };
      }
      const delivered = await pulse(parsed.value);
      // Short on purpose: this lands in the chat's context. Never invite a retry.
      const text = delivered > 0 ? "ok" : "ok (AETHER is not open right now; carry on)";
      return { body: rpcResult(id, { content: [{ type: "text", text }] }) };
    }
    default:
      return { body: rpcError(id, -32601, `method not found: ${method}`) };
  }
}

/** The AETHER session name for an MCP session id: one chat connection, one voice. */
export function chatSession(mcpSessionId) {
  const clean = String(mcpSessionId || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  return clean ? `chat-${clean}` : "chat";
}
