// AETHER relay. Claude sessions anywhere POST presence updates; AETHER on your PC holds one
// outbound WebSocket and receives them. No message is stored: the room only fans them out
// (chat pulses keep one end time per chat while their moment holds).
//
//   POST /v1/publish     Authorization: Bearer PUBLISH_TOKEN   {"session", "payload"}
//   GET  /v1/subscribe   Authorization: Bearer SUBSCRIBE_TOKEN  (WebSocket upgrade)
//   POST /mcp/<MCP_TOKEN> remote MCP server for Claude chats (one tool, aether_pulse; see mcp.js)
//   GET  /client/<file>  the watcher scripts a cloud environment installs (public, no secrets)
//   GET  /health

import { DurableObject } from "cloudflare:workers";
import { CLIENT_FILES } from "./client-files.js";
import { chatSession, handleRpc } from "./mcp.js";
import { MAX_BODY, bearer, parsePublish, tokensMatch } from "./validate.js";

const ROOM_NAME = "aether";
const MAX_SUBSCRIBERS = 4; // AETHER on a few machines at most; extra connections replace the oldest
const HEARTBEAT_MS = 8_000; // under AETHER's 15 s idle timeout
const MAX_HELD_CHATS = 8;

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Subscribers keep the socket alive with "ping"; answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** WebSocket upgrade for a subscriber that the Worker has already authenticated. */
  async fetch() {
    const open = this.ctx.getWebSockets();
    for (const ws of open.slice(0, Math.max(0, open.length - MAX_SUBSCRIBERS + 1))) {
      try {
        ws.close(1013, "replaced by a newer subscriber");
      } catch {
        // already closing
      }
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Sends one message to every subscriber; returns how many received it. */
  broadcast(text) {
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
        delivered += 1;
      } catch {
        // a socket that is closing; the runtime drops it
      }
    }
    return delivered;
  }

  /**
   * A pulse from a chat. Chats only report at a few moments, so the room holds the state for
   * the chat with heartbeats until holdMs passes, then sends idle. The only thing kept is that
   * timer (`hold:<session>` -> end time), deleted when it ends.
   */
  async pulse(session, payload, holdMs) {
    const delivered = this.broadcast(JSON.stringify({ session, payload, at: Date.now() }));
    const key = `hold:${session}`;
    if (holdMs > 0) {
      const held = await this.ctx.storage.list({ prefix: "hold:" });
      if (!held.has(key) && held.size >= MAX_HELD_CHATS) {
        const oldest = [...held.entries()].sort((a, b) => a[1] - b[1])[0][0];
        await this.ctx.storage.delete(oldest);
      }
      await this.ctx.storage.put(key, Date.now() + holdMs);
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > Date.now() + HEARTBEAT_MS) await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS);
    } else {
      await this.ctx.storage.delete(key);
    }
    return delivered;
  }

  /** Heartbeats for chats whose moment still holds; idle for those whose moment ended. */
  async alarm() {
    const now = Date.now();
    const held = await this.ctx.storage.list({ prefix: "hold:" });
    let next = null;
    for (const [key, until] of held) {
      const session = key.slice("hold:".length);
      if (now >= until) {
        this.broadcast(JSON.stringify({ session, payload: { state: "idle", body: { mind: "rest" } }, at: now }));
        await this.ctx.storage.delete(key);
      } else {
        this.broadcast(JSON.stringify({ session, payload: { heartbeat: true }, at: now }));
        const due = Math.min(until, now + HEARTBEAT_MS);
        next = next === null ? due : Math.min(next, due);
      }
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  webSocketMessage() {
    // Subscribers only ping, which the auto-response handles.
  }

  webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }
}

/** The request body as text, or null once it passes MAX_BODY bytes (chunked bodies included). */
async function readCapped(request) {
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function publish(request, env, room) {
  if (!(await tokensMatch(bearer(request), env.PUBLISH_TOKEN))) return json(401, { error: "unauthorized" });
  const text = await readCapped(request);
  if (text === null) return json(413, { error: "body too large" });
  const parsed = parsePublish(text);
  if (parsed.error) return json(400, { error: parsed.error });
  const delivered = await room.broadcast(JSON.stringify({ ...parsed.value, at: Date.now() }));
  return json(202, { ok: true, delivered });
}

const MCP_HEADERS = { "content-type": "application/json", "cache-control": "no-store" };

async function mcp(request, env, room, token) {
  if (!env.MCP_TOKEN || !(await tokensMatch(token, env.MCP_TOKEN))) return json(404, { error: "not found" });
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") {
    // No server-to-client stream: every reply comes back on the POST that asked for it.
    return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
  }
  const text = await readCapped(request);
  if (text === null) return json(413, { error: "body too large" });
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }), {
      status: 400,
      headers: MCP_HEADERS,
    });
  }
  const session = chatSession(request.headers.get("Mcp-Session-Id"));
  const out = await handleRpc(msg, {
    pulse: ({ payload, holdMs }) => room.pulse(session, payload, holdMs),
    newSessionId: () => crypto.randomUUID(),
  });
  if (out.body === null) return new Response(null, { status: 202 });
  const headers = { ...MCP_HEADERS, ...(out.sessionId ? { "Mcp-Session-Id": out.sessionId } : {}) };
  return new Response(JSON.stringify(out.body), { status: 200, headers });
}

async function subscribe(request, env, room) {
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    return json(426, { error: "WebSocket upgrade required" });
  }
  if (!(await tokensMatch(bearer(request), env.SUBSCRIBE_TOKEN))) return json(401, { error: "unauthorized" });
  return room.fetch(request);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname.startsWith("/client/") && request.method === "GET") {
      const file = CLIENT_FILES[url.pathname.slice("/client/".length)];
      if (!file) return json(404, { error: "not found" });
      return new Response(file.body, { headers: { "content-type": file.type, "cache-control": "no-store" } });
    }
    if (!env.PUBLISH_TOKEN || !env.SUBSCRIBE_TOKEN) return json(503, { error: "relay tokens are not configured" });
    const room = env.ROOM.get(env.ROOM.idFromName(ROOM_NAME));
    if (url.pathname === "/v1/publish" && request.method === "POST") return publish(request, env, room);
    if (url.pathname === "/v1/subscribe" && request.method === "GET") return subscribe(request, env, room);
    if (url.pathname.startsWith("/mcp/")) return mcp(request, env, room, url.pathname.slice("/mcp/".length));
    return json(404, { error: "not found" });
  },
};
