# AETHER — topological AI presence window

Frameless, transparent, always-on-top desktop window rendering an audio/telemetry-reactive
3D node lattice. Tauri v2 (Rust) + Three.js (TypeScript), driven over a local HTTP/WS API.

## Run

Prereqs: Node 22+, Rust (stable), and the Tauri v2 system deps for your OS
(https://v2.tauri.app/start/prerequisites/ — on Linux: webkit2gtk-4.1, libayatana-appindicator3).

```bash
npm install
npm run tauri dev          # dev window + hot reload
npm run tauri build        # release bundle
node scripts/simulate.js   # in another terminal: cycle all six states (add --loop, --only speaking)
./scripts/test_states.sh   # same via curl
```

Browser-only preview of the renderer (no window shell): `npm run dev`, open
`http://127.0.0.1:1420/?dev&state=thinking&intensity=0.8`, keys 1–6 switch states.

## Controls

| Input | Action |
|---|---|
| Drag | Move window |
| Scroll | Scale 160–800 px, centre-anchored, 1:1 |
| Double-click | Toggle always-on-top |
| Right-click / tray icon | Pin on Top, Click-Through Mode, Preset State, Reset Position, Quit |

Click-through mode makes the window ignore the mouse, so the **tray menu is the way back out**.
Presets chosen from the menu are sticky (no idle timeout) until the next API update.

## API — `127.0.0.1:9420`

```bash
curl -X POST http://127.0.0.1:9420/state -H 'Content-Type: application/json' \
  -d '{"state":"thinking","intensity":0.75,"amplitude":0,"theme":"monochrome","label":"Synthesizing…"}'
curl http://127.0.0.1:9420/state
```

- `state`: idle | listening | thinking | executing | speaking | error (a POST needs `state`, `body` or `gesture`)
- `intensity` 0–1: node count, filament radius, harmonic complexity
- `amplitude` 0–1: live modulation (TTS RMS, token rate). Without a stream, speaking/listening synthesize a cadence.
- `theme`: `default` | `monochrome`
- `label`: shown under the lattice on hover, fades after 2 s
- `body`, `gesture`, `words` (v0.2): posture dials, one-shot motions and drifting thought words. See [docs/BODY-LANGUAGE.md](docs/BODY-LANGUAGE.md).

`ws://127.0.0.1:9420/ws` takes the same JSON at up to 60 Hz; `state` may be omitted to stream amplitude only;
`{"heartbeat":true}` holds the current state. Any non-idle state reverts to idle after 15 s without a message.
Requests carrying a non-local browser `Origin` are refused (403), so web pages can't drive it.

## Claude Code integration

`scripts/claude-hook.mjs` turns Claude Code hook events into AETHER states:

| Hook event | State | Label |
|---|---|---|
| UserPromptSubmit, PostToolUse | thinking | Thinking… |
| PreToolUse | executing | tool + short detail, e.g. `Bash: Build release` |
| PostToolUseFailure, StopFailure | error | what failed |
| Notification | listening | the notification text |
| Stop | speaking for 2.5 s, then idle | Done |
| SessionEnd | idle | |

While a turn is running, the hook keeps a detached `scripts/aether-heartbeat.mjs` sending
`{"heartbeat":true}` over the WebSocket every 5 s, so long thinking doesn't trip the 15 s idle timeout.
It exits when the turn ends, after 10 min with no hook event, or when AETHER can't be reached.
**Body language (v0.2).** Each event also carries posture (focus, tempo, tension, depth, confidence, lean, domain)
worked out from the rhythm of recent tool calls, plus a gesture such as `scan` for a search or `ripple` for an edit.
The heartbeat tails the local transcript and sends a few key terms from each new thought, so you can watch
what Claude is thinking about. The full vocabulary is in [docs/BODY-LANGUAGE.md](docs/BODY-LANGUAGE.md).

**Movement language (v0.3).** The lattice is now a living flock (cohesion, alignment, separation) drawn
toward shapes that twelve verbs describe: rest, hold, coalesce, explore, deduce, probe, follow, grow, lead,
weave, evolve and scatter. Tool calls and reasoning choose the verb, and work running in parallel splits off
as separate voices. See [docs/MOVEMENT-LANGUAGE.md](docs/MOVEMENT-LANGUAGE.md).

**Every session (v0.4).** Cloud sessions, such as the cloud threads of a Claude project, reach AETHER
through a small relay on Cloudflare's free plan. A watcher in the cloud container reads the session's
transcript and publishes only derived signals; AETHER keeps one outbound connection to the relay. One
session leads the body and the others orbit it as voices. See [docs/RELAY.md](docs/RELAY.md).

**Chats too (v0.5).** Regular Claude chats on claude.ai and in the Claude apps have no hooks, so the
relay also serves a remote MCP connector with one tool, `aether_pulse`, that the chat calls to report
what kind of moment it is in. See [docs/CHATS.md](docs/CHATS.md).

If AETHER isn't running, the hook does nothing and always exits 0, so it never slows or breaks Claude.

To enable it, add a hook entry per event to `~/.claude/settings.json` (merge with any hooks you have),
using the absolute path to the script:

```json
{
  "hooks": {
    "UserPromptSubmit":   [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5 }] }],
    "PreToolUse":         [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5 }] }],
    "PostToolUse":        [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5 }] }],
    "PostToolUseFailure": [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5 }] }],
    "Notification":       [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5 }] }],
    "StopFailure":        [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5 }] }],
    "SessionEnd":         [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5 }] }],
    "Stop":               [{ "hooks": [{ "type": "command", "command": "node /path/to/aether-presence/scripts/claude-hook.mjs", "timeout": 5, "async": true }] }]
  }
}
```

`Stop` is async because it waits 2.5 s before going idle. Set `AETHER_PORT` if you changed the port.

## Windows build note

If `cargo` reports ``linker `link.exe` not found`` even though the VS Build Tools are installed, run the build
from a Visual Studio developer environment, e.g.
`cmd /c '"%ProgramFiles(x86)%\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat" && npm run tauri dev'`.
``LNK1181: cannot open input file 'kernel32.lib'`` means the Windows 10/11 SDK is missing: install it with
`winget install Microsoft.WindowsSDK.10.0.26100` from an admin terminal.

## Config

`~/.aether-presence/config.json` — `x`, `y` (physical px), `size` (logical px), `always_on_top`, `port`,
`idle_timeout_secs`. Written ~1 s after moves/resizes. A saved position that's no longer on any monitor is ignored.

## Notes / deviations from SPEC.md

- **No post-process bloom.** UnrealBloomPass destroys canvas alpha, which breaks the transparent window.
  Glow comes from premultiplied additive point sprites + the halo shader instead.
- **Filaments** use a precomputed 7-nearest-neighbour candidate graph (~4.5k edges) whose visibility follows the
  live distance threshold ε, instead of an O(n²) search per frame. "Rewiring" in thinking = per-edge ε oscillation.
- **RAM budget (< 80 MB)** is not realistic for any system-WebView app: WKWebView / WebView2 helper processes alone
  usually exceed it. Measure total process-tree RSS on your machine; the Rust side is a few MB.
- Frame rate: 30 fps when idle/error and settled, 60 fps when active or mid-transition, paused when hidden.
