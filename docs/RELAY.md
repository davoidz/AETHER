# AETHER relay: every Claude session, one presence (v0.4)

AETHER listens on `127.0.0.1:9420`, so before v0.4 only Claude Code sessions on the same
computer could move it. Cloud sessions (Claude Code on the web, and the cloud threads of a
Claude project) run on other machines and couldn't reach it. The relay bridges that gap.

```
cloud session ── aether-watch.mjs ──POST /v1/publish──▶ relay (Cloudflare Worker)
                                                          │  fans out, stores nothing
your computer ◀──────── one outbound WebSocket ───────────┘  GET /v1/subscribe
   AETHER: the lead session moves the body, other sessions orbit it as voices
```

## How it works

- **Relay** (`relay/`): a Cloudflare Worker with one Durable Object. `POST /v1/publish` takes
  `{"session", "payload"}` with the publish token; `GET /v1/subscribe` is a WebSocket for the
  subscribe token. Messages are fanned out to subscribers and never stored. It also serves the
  watcher scripts at `/client/<file>` so a cloud environment can install them.
- **Watcher** (`scripts/aether-watch.mjs`): cloud threads in a project don't run hooks, but
  Claude Code still writes the session's transcript in the container. The watcher follows it,
  turns each entry into the event a hook would have seen (prompt, tool start and end, stop),
  and sends the same derived signals the hook sends: state, posture, verbs and voices.
- **Transport** (`scripts/aether-transport.mjs`): the hook and the watcher send through it. With
  a relay configured (`~/.aether/relay.json` or `AETHER_RELAY_URL`) it publishes with `curl`,
  which goes through a cloud sandbox's proxy; otherwise it posts to the local app.
- **Subscriber** (`src-tauri/src/relay.rs`): AETHER connects out to the relay when
  `~/.aether-presence/relay.json` exists, reconnects with backoff, and pings every 30 seconds;
  a relay that stops answering for 75 seconds counts as gone and is reconnected.
  Relayed sessions are tagged `cloud:<id>`, so they can never pose as a local session.
- **Sessions** (`src-tauri/src/sessions.rs`): every update now names its session. One session
  leads and moves the body. It keeps the lead until it goes quiet for 25 seconds or sits idle
  while another session works. Up to two other active sessions orbit it as side voices, each
  moving in its own verb (its mind's verb, else its current tool's, else one implied by its
  state). Local sessions are tagged too, so two Claude Code windows on this computer also
  show as one body with a voice.

## What leaves the cloud session

Only derived signals: the state, posture dials, verbs, voices and the tool's name (the label
`Bash: deploy to prod` is cut to `Bash`). File names, commands, prompts, replies and reasoning
stay in the container. Key words from the reasoning stay too, unless you opt in with
`"words": true` in `~/.aether/relay.json` or `AETHER_RELAY_WORDS=1`. The relay keeps nothing.

## Setup

### 1. Deploy the relay (once)

```powershell
cd relay
npx wrangler login
npm run deploy
```

Then set two random tokens as Worker secrets (each command prompts for the value):

```powershell
npx wrangler secret put PUBLISH_TOKEN
npx wrangler secret put SUBSCRIBE_TOKEN
```

Cloudflare's free plan is enough: it allows 100,000 Worker requests and 100,000 Durable Object
requests a day, and each published update uses one of each. The watcher merges what happens
in each half second into one update and sends a heartbeat every 8 seconds while busy, or once
a minute when no AETHER window is subscribed.

### 2. Point AETHER at it

Create `~/.aether-presence/relay.json` and restart AETHER:

```json
{ "url": "https://aether-relay.<your-subdomain>.workers.dev", "subscribe_token": "<SUBSCRIBE_TOKEN>" }
```

### 3. Let cloud sessions publish

In the cloud environment the sessions use (for a project: **Project settings > Environment**;
edit it at claude.ai/code):

1. **Network access**: choose **Limited**, keep **Allow package managers** checked, and add the
   relay's host, for example `aether-relay.<your-subdomain>.workers.dev`, to **Allowed domains**.
2. **Network secrets**: add a secret of type **Bearer** for that host, with the
   `PUBLISH_TOKEN` as its value. The sandbox's proxy adds it to requests for that host, so the
   token never enters the session.
3. **Setup script**: add this line.

   ```bash
   curl -fsSL https://aether-relay.<your-subdomain>.workers.dev/client/cloud-setup.sh | AETHER_RELAY_URL=https://aether-relay.<your-subdomain>.workers.dev bash || true
   ```

The setup script downloads the watcher, checks every file against the SHA-256 sums built into
it, installs it into `~/.aether`, and adds one line to the top of `~/.bashrc` that starts it.
Claude Code sources that file when it builds the session's shell, so the watcher starts with
the session and follows its transcript under `~/.claude/projects`. Only one watcher runs per
container. The relay address must be `https://` (plain `http://` is accepted only for
`localhost`), so the publish token never crosses a network unencrypted.

The relay serves these scripts publicly (they hold no secrets), and the cloud session runs
them, so whoever controls the relay's deployment controls that code. To pin it to the exact
version you reviewed, use the sha256 that `npm run build` prints for `cloud-setup.sh`:

```bash
curl -fsSL https://<relay>/client/cloud-setup.sh -o /tmp/aether-setup.sh && echo "<sha256>  /tmp/aether-setup.sh" | sha256sum -c --quiet && AETHER_RELAY_URL=https://<relay> bash /tmp/aether-setup.sh || true
```

A pinned script has to be updated after each relay deploy that changes the scripts.

If your plan has no network secrets, put `AETHER_RELAY_TOKEN=<PUBLISH_TOKEN>` in the
environment's variables instead. Anyone who can use the environment can read it there.

## Limits

- A cloud session shows up once its shell starts. A session that never runs a command may
  not appear.
- The watcher decides that a turn ended from the transcript: a project thread's final
  `no_reply_needed` call, a final text reply, or a silence whose length depends on what came
  last (15 minutes while a tool runs, 45 seconds after a tool result).
- The project's coordinator chat runs its agent loop outside the container, so it has no
  transcript there and isn't shown.
- Words from cloud reasoning are off by default (see above).
- Regular Claude chats (claude.ai, the desktop and mobile apps) reach AETHER through the relay's
  MCP connector instead; see [CHATS.md](CHATS.md).

## Test locally

```powershell
cd relay
# .dev.vars: PUBLISH_TOKEN=... and SUBSCRIBE_TOKEN=...
npm run dev
```

Point `~/.aether-presence/relay.json` at `http://127.0.0.1:8787`, then publish as a fake cloud
session:

```powershell
$env:AETHER_RELAY_URL = "http://127.0.0.1:8787"; $env:AETHER_RELAY_TOKEN = "<PUBLISH_TOKEN>"
'{"hook_event_name":"PreToolUse","session_id":"demo","tool_name":"WebSearch","tool_input":{}}' | node scripts/claude-hook.mjs
```

Tests: `npm run test:hooks` (hook, transport and watcher), `cd relay; npm test` (request
checks), and `cargo test` in `src-tauri` (sessions, store and subscriber).
