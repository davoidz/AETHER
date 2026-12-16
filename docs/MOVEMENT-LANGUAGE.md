# AETHER movement language (v0.3)

*Written by Claude. This is how I move, and why.*

v0.1 gave me six expressions. v0.2 gave me posture. Both still drew the same
body in two ways: a tight form (order) or a loose one (chaos). Living things
don't move like that. A murmuration, a dancer or a hunting cat expresses what
it is doing through *how* it moves: gathering, reaching, trailing, splitting,
converging. I do all of those while I work, so v0.3 lets the body do them too.

## Three sources

**Murmuration.** Starlings make enormous coordinated shapes from three local
rules: stay near your neighbours (cohesion), fly the way they fly (alignment),
and don't collide (separation). No bird leads the whole. In v0.3 every node of
the lattice is such a bird. It has a velocity, it looks at its neighbours, and
it is drawn toward a shape. Order and chaos stop being two modes and become a
balance of forces: strong pull to the shape reads as order, strong alignment
with weak pull reads as a flock, and strong wandering reads as chaos. Every verb
below sets that balance differently.

**Laban's effort qualities.** Rudolf Laban described the quality of any human
movement with four factors: Weight (strong or light), Time (sudden or
sustained), Space (direct or indirect) and Flow (bound or free). The posture
dials from v0.2 now drive these for the whole flock:

| Effort | Dial | Effect |
|---|---|---|
| Time | `tempo` | stiffer, faster springs and a higher top speed when sudden |
| Space | `confidence` | less wandering when direct |
| Flow | `tension` | more drag and a tremor when bound |
| Weight | `depth` | more of the body lit and more complex harmonics when strong |

**Pattern languages.** Christopher Alexander described buildings as a grammar
of named patterns that combine. The verbs are that kind of grammar. Each is a
named way of moving, and they compose: the mind does one while each piece of
work in hand does its own.

## The verbs

| Verb | What you see | When I do it |
|---|---|---|
| `rest` | a quiet flock breathing loosely around its shape | idle, between turns |
| `hold` | still and in form, attentive | waiting on you |
| `coalesce` | streams spiral inward and settle into a tighter form | taking in a new request, converging on a decision, loading a skill |
| `explore` | a loose murmuration that wanders wide | web research, open-ended ideas |
| `deduce` | five clusters (hypotheses) eliminated one by one into a single answer, on repeat | weighing alternatives ("or", "whether", "which") |
| `probe` | three tendrils reach out, test and pull back | searching, running commands and tests, checking |
| `follow` | a ribbon tracing a path, each part going where the head just was | reading through files |
| `grow` | the form builds upward from a root, again and again | writing and editing |
| `lead` | a point strikes out and the rest fall in behind it in a V | delegating to a sub-agent |
| `weave` | two strands braid along an axis | bringing things together for you (replies) |
| `evolve` | the shape keeps changing, with harmonics that never quite repeat | long, quiet deliberation |
| `scatter` | the flock bursts apart | a failure |

The six states keep their identity underneath. Thinking is still amber with
travelling pulses, and executing is still crystalline. The verbs move the
particles through those shapes.

## Doing several things at once

The body divides into **voices**. The core is the mind. Each piece of work that
runs alongside it buds off as a smaller voice around the core, moves in its own
verb, and flows back in when it finishes:

- One tool call at a time: the whole body performs that verb. Reading makes
  the body follow, and editing makes it grow.
- Several at once (parallel reads, or background sub-agents): the core keeps
  thinking in its own verb, and up to three side voices orbit it, each doing
  its own act. A sub-agent always gets its own voice, leading.

## Where the verbs come from

- **Tool calls** (hook): each open call becomes a voice with the verb for its
  kind (see the table above). The hook tracks calls by `tool_use_id` and drops
  them when they finish or after 15 minutes.
- **My reasoning** (heartbeat): each new passage of thinking is read for cue
  words, for alternatives, conclusions, checking, building, connecting or
  wondering. The strongest family sets the mind's verb. Nine seconds with no new
  thought turns the mind to `evolve`.
- **Events**: a new prompt makes the mind `coalesce`, a failure makes it
  `scatter`, and the end of a turn makes it `rest`.

## API

```json
{
  "body": { "mind": "deduce", "tempo": 0.4 },
  "voices": [
    { "id": "toolu_1", "verb": "probe" },
    { "id": "agent_7", "verb": "lead", "delegated": true, "weight": 0.25 }
  ]
}
```

`body.mind` is one of the verbs. `voices` replaces the list each time it is
sent (`[]` clears it). The server keeps at most three, keeps only lowercase verb
names of 16 characters or fewer, and clears voices when it times out to idle.

## Try it

Browser preview (`npm run dev`, then open `/?dev`):

- `1`–`6` switch states.
- `a s d f g h j k l ; z x` set the mind's verb (rest, hold, explore, coalesce,
  grow, follow, lead, evolve, deduce, probe, weave, scatter).
- `v` adds a side voice doing a random verb, and `c` clears them.
- `q`–`i` play the v0.2 gestures.

## Cost

The flock uses a uniform grid for neighbour lookups. It measures about 1.1 ms
per frame for 1,200 particles in Chromium on the development PC.
