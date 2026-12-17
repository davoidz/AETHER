// Pure request checks for the relay, kept free of Workers-only imports so node can test them.

export const MAX_BODY = 8 * 1024; // one presence update is a few hundred bytes
const SESSION_RE = /^[A-Za-z0-9:_.-]{1,64}$/;

/** The token from an `Authorization: Bearer <token>` header, or "". */
export function bearer(request) {
  const h = request.headers.get("Authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

/** Constant-time token check: compares SHA-256 digests, so length and content leak nothing. */
export async function tokensMatch(given, expected) {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * Parses a publish body: `{"session": "<id>", "payload": {...}}`.
 * Returns `{ value }` or `{ error }`. The payload itself is sanitized again by AETHER.
 */
export function parsePublish(text) {
  if (typeof text !== "string" || text.length === 0) return { error: "empty body" };
  if (text.length > MAX_BODY) return { error: "body too large" };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { error: "invalid JSON" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "body must be an object" };
  const { session, payload } = body;
  if (typeof session !== "string" || !SESSION_RE.test(session)) {
    return { error: "session must be 1-64 characters of letters, digits, : _ . -" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { error: "payload must be an object" };
  return { value: { session, payload } };
}
