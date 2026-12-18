// AETHER relay. Claude sessions anywhere POST presence updates; AETHER on your PC holds one
// outbound WebSocket and receives them. Nothing is stored: the room only fans messages out.
//
//   POST /v1/publish     Authorization: Bearer PUBLISH_TOKEN   {"session", "payload"}
//   GET  /v1/subscribe   Authorization: Bearer SUBSCRIBE_TOKEN  (WebSocket upgrade)
//   GET  /client/<file>  the watcher scripts a cloud environment installs (public, no secrets)
//   GET  /health

import { DurableObject } from "cloudflare:workers";
import { CLIENT_FILES } from "./client-files.js";
import { MAX_BODY, bearer, parsePublish, tokensMatch } from "./validate.js";

const ROOM_NAME = "aether";
const MAX_SUBSCRIBERS = 4; // AETHER on a few machines at most; extra connections replace the oldest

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
    return json(404, { error: "not found" });
  },
};
