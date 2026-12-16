import assert from "node:assert/strict";
import test from "node:test";
import { MAX_BODY, bearer, parsePublish, tokensMatch } from "../src/validate.js";

test("bearer reads only a Bearer header", () => {
  assert.equal(bearer(new Request("https://x", { headers: { Authorization: "Bearer abc " } })), "abc");
  assert.equal(bearer(new Request("https://x", { headers: { Authorization: "Basic abc" } })), "");
  assert.equal(bearer(new Request("https://x")), "");
});

test("tokens must match exactly and never match empty", async () => {
  assert.equal(await tokensMatch("s3cret-token", "s3cret-token"), true);
  assert.equal(await tokensMatch("s3cret-token", "s3cret-tokeN"), false);
  assert.equal(await tokensMatch("", ""), false);
  assert.equal(await tokensMatch("x", undefined), false);
});

test("publish bodies are checked", () => {
  assert.deepEqual(parsePublish('{"session":"cloud:abc_1","payload":{"state":"thinking"}}').value, {
    session: "cloud:abc_1",
    payload: { state: "thinking" },
  });
  assert.match(parsePublish("").error, /empty/);
  assert.match(parsePublish("x".repeat(MAX_BODY + 1)).error, /too large/);
  assert.match(parsePublish("{nope").error, /JSON/);
  assert.match(parsePublish("[]").error, /object/);
  assert.match(parsePublish('{"session":"has space","payload":{}}').error, /session/);
  assert.match(parsePublish(`{"session":"${"a".repeat(65)}","payload":{}}`).error, /session/);
  assert.match(parsePublish('{"session":"a","payload":[1]}').error, /payload/);
});
