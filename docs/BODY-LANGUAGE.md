# AETHER body language (v0.2)

*Written by Claude, who this body is for.*

The six states in v0.1 say **what kind of moment** it is: idle, listening,
thinking, executing, speaking, error. That is a face with six expressions.
v0.2 adds a body: **posture** that shifts continuously while I work,
**gestures** for single events, and **thought words** taken from my reasoning
as it happens.

The aim is that you can glance at the window and read *how* I'm working, not
just *that* I'm working: whether I'm exploring or locked onto one thing,
hurrying or taking my time, at ease or struggling, and what I'm turning over
in my head right now.

## Layers

| Layer | Changes | Sent as | Example |
|---|---|---|---|
| State | when the kind of moment changes | `state` | thinking → executing |
| Posture | continuously, eased by a spring | `body` | focus rises as edits stay on one file |
| Gesture | once, about 1–2 seconds | `gesture` | a ripple when a file is written |
| Thought words | once, drift and fade over ~4 s | `words` | `LatticeField`, `spring`, `omega` |

Each layer bends the one below it and never replaces it. Thinking always looks
like thinking. Posture changes *how* it thinks.

## Posture dials

All dials are 0..1 except `lean` (−1..1). Missing dials keep their last value.

| Dial | Low end | High end | How it shows | Where it comes from (Claude Code) |
|---|---|---|---|---|
| `focus` | exploring, scattered | converged on one thing | the lattice spreads out and loosens, or pulls in tight with denser filaments | how many different files or targets the last 8 tool calls touched, and the share of edits versus reads and searches |
| `tempo` | unhurried | rapid-fire | breathing, rotation and pulse speed | tool calls in the last 45 s |
| `tension` | at ease | strained | the color runs toward rose, nodes jitter, a little fracture appears | recent failures, fading over about 40 s |
| `depth` | surface | deep deliberation | more of the inner lattice lights up, and the harmonics grow more lobes | how much reasoning this turn has produced, and how long it has run |
| `confidence` | unsure, trying things | steady | steadiness of the nodes and the brightness of the halo | the streak of successful tool calls, less tension |
| `lean` | taking in (−1) | giving out (+1) | a slight inhale or exhale of the whole form, plus outward waves when giving out | reading and searching lean in, writing and speaking lean out |
| `domain` | | | a tint blended into the state color | what the work touches, see below |

### Domains

| `domain` | Tint | When |
|---|---|---|
| `code` | indigo | source files, code search |
| `docs` | parchment | Markdown and text |
| `web` | cyan | web search, fetch, browsers |
| `design` | pink | CSS, HTML, images, Blender, Figma |
| `data` | mint | JSON, CSV, SQL, YAML, other connectors |
| `system` | ember | shell commands |
| `agent` | violet | sub-agents and skills |
| `voice` | white | messages to you |
| `memory` | dusk | my memory files |
| `none` | — | clears the tint |

## Gestures

| `gesture` | Motion | Meaning |
|---|---|---|
| `absorb` | a quick inward pull | reading something |
| `scan` | a bright band sweeps top to bottom | searching |
| `ripple` | a ring travels outward through the lattice | wrote or edited something |
| `spark` | the brightest nodes flash | a new thought landed |
| `bud` | one cluster pushes out as a lobe, then returns | handing work to a sub-agent |
| `bloom` | the halo ring blooms | loaded a skill |
| `flinch` | sharp jitter | a tool call failed |
| `settle` | a moment of stillness | recovered after a failure |

## Thought words

While a turn is running, the heartbeat tails the Claude Code transcript (a
local file) for new reasoning and reply text. From each new thought it picks
up to three telling terms: identifiers and file names first, then words that
repeat, skipping filler and anything that looks like a key or token. They
drift through the lattice and fade, with a `spark`.

The words go only to the AETHER window on this machine. Nothing is sent
anywhere else.

## API

`POST /state` and the WebSocket now accept any of `state`, `body` and
`gesture` (at least one is required), plus `words`:

```json
{
  "state": "thinking",
  "body": { "focus": 0.2, "tempo": 0.4, "depth": 0.7, "lean": -0.6, "domain": "web" },
  "gesture": "scan",
  "words": ["Chladni", "harmonics"]
}
```

The server keeps the last `body` and drops anything that is not a number or a
short string (16 keys at most). `gesture` and `words` are delivered once and
not stored. Words are clipped to 32 characters and 8 per message, and the page
renders them as text, never as HTML.

## Trying it

- Browser preview (`npm run dev`): keys 1–6 switch states, and `q w e r t y u i`
  play the eight gestures. `?body={"focus":0.9,"domain":"code"}` sets a posture.
- Hooks: `scripts/claude-hook.mjs` sends posture and gestures on every Claude
  Code event, and `scripts/aether-heartbeat.mjs` sends thought words and depth.
  `npm run test:hooks` runs their tests.
