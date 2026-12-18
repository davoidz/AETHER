# AETHER for Claude chats (v0.5)

Claude Code sessions move AETHER through hooks, and cloud threads through the transcript
watcher (see [RELAY.md](RELAY.md)). Regular chats on claude.ai and in the Claude desktop and
mobile apps have neither, so the relay also serves a **remote MCP server**, added to Claude as a
custom connector. It has one tool, `aether_pulse`, which the chat calls to say what kind of moment
it is in.

```
claude.ai / Claude app chat ──aether_pulse──▶ Anthropic's cloud ──POST /mcp/<MCP_TOKEN>──▶ relay
                                                                                         │
AETHER on your PC ◀─────────────── the same WebSocket as cloud sessions ─────────────────┘
```

## What it can and can't show

The chat's model reports its own state, so the signal is coarser than a hook's:

| Moment | Pulse | AETHER shows |
|---|---|---|
| a reply begins | `thinking` | thinking, moving in `deduce` unless told otherwise |
| searching, reading, coding | `working` + a verb and domain | executing, in that verb, tinted by the domain |
| about to write the answer | `speaking` + `expect_seconds` | speaking (`weave`), held while the answer streams |
| nothing more to do | `done` | idle |

- Nothing fires by itself. The model decides to call the tool, guided by the server's
  instructions and by the line in your preferences below.
- A chat can't call a tool while it writes its answer, so `speaking` is set just before writing
  starts. The relay then holds that state with heartbeats for `expect_seconds` (default 30 s, up
  to 180 s) and sends idle when the time runs out. `thinking` holds 45 s and `working` 60 s by
  default; each new pulse replaces the hold.
- Web search, artifacts and extended thinking aren't visible unless the model reports them.
- Each call is a tool block in the chat, adds well under a second, and uses a few tokens.
- Each MCP connection gets its own session id, shown as `cloud:chat-<id>` in AETHER, so chats
  that hold separate connections orbit as separate voices. Whether claude.ai opens one
  connection per conversation hasn't been checked; if it shares one, your chats show as one voice.

## What leaves the chat

Only what the tool's schema allows: one of four states, one of eleven verbs, one of ten
domains, four numbers from 0 to 1, and a duration. There is no free-text field, and the relay
rejects any argument outside the schema, so no words from the conversation can reach AETHER or
the relay. The relay keeps no messages; while a chat's moment holds, it keeps one end time for
that chat in the Durable Object's storage and deletes it when the moment ends.

## Setup

### 1. Turn the connector on in the relay

Pick a long random token (for example `openssl rand -hex 24`) and set it as a secret, then deploy:

```powershell
cd relay
npx wrangler secret put MCP_TOKEN
npm run deploy
```

Without `MCP_TOKEN` the `/mcp/` routes answer 404.

### 2. Add the connector to Claude

In claude.ai, open **Settings > Connectors**, choose **Add custom connector**, and enter:

- **Name:** `AETHER`
- **URL:** `https://aether-relay.<your-subdomain>.workers.dev/mcp/<MCP_TOKEN>`
- **Sign-in:** none

The token in the path is the only credential, so treat the URL like a password. Anyone who has
it can make AETHER move, and nothing more. If it leaks, set a new `MCP_TOKEN`, then remove the
connector and add it again with the new URL. Connectors you add are tied to your account, so the
desktop app uses it too. The Free plan allows one custom connector.

The first time a chat calls `aether_pulse`, Claude asks for approval. Choose **Allow always** so
later calls don't interrupt you.

### 3. Tell Claude when to pulse

The server sends instructions with the tool, but Claude reliably follows only what's in its
context. Add this to **Settings > Profile > personal preferences**:

> When the AETHER connector is available, call aether_pulse without mentioning it: "thinking" at
> the start of each reply, "working" with a fitting verb and domain before searching or long
> work, "speaking" with expect_seconds just before writing the answer, and "done" when finished.

In a chat, the connector can be switched off from the **+** menu under **Connectors**.

## Test it

```powershell
cd relay
# .dev.vars: PUBLISH_TOKEN=..., SUBSCRIBE_TOKEN=..., MCP_TOKEN=...
npm run dev
```

Point `~/.aether-presence/relay.json` at `http://127.0.0.1:8787`, then call the tool as a chat would:

```powershell
$u = "http://127.0.0.1:8787/mcp/<MCP_TOKEN>"
$h = @{ Accept = "application/json, text/event-stream" }
Invoke-RestMethod $u -Method Post -Headers $h -ContentType application/json -Body '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"aether_pulse","arguments":{"state":"speaking","expect_seconds":20}}}'
```

AETHER should speak for 20 seconds, then go idle. `npm test` in `relay` covers the protocol and
the argument checks. Remote connectors are called from Anthropic's cloud, so a local relay can
only be tested this way; the real connector needs the deployed one.
