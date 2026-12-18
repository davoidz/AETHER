/**
 * The movement vocabulary (v0.3). Each verb is a way of moving, built from the
 * same few ingredients a murmuration uses (cohesion, alignment, separation) plus
 * a pull toward a shape the verb draws, and some wandering. See
 * docs/MOVEMENT-LANGUAGE.md for what each one means and when it is used.
 */

export const VERBS = [
  "rest", // a quiet flock breathing around its shape
  "hold", // still, attentive, in form
  "explore", // a loose murmuration wandering wide
  "coalesce", // streams spiral inward and settle into form
  "grow", // the form builds outward from a root, again and again
  "follow", // a ribbon tracing a path, every part after the one ahead
  "lead", // a point strikes out and the rest fall in behind in a V
  "evolve", // the shape itself keeps changing, slowly
  "deduce", // several candidate clusters, pruned one by one to a single answer
  "probe", // tendrils reach out, test, and pull back
  "weave", // two strands braid together
  "scatter", // order breaks: the flock bursts apart
] as const;
export type Verb = (typeof VERBS)[number];

export function isVerb(v: unknown): v is Verb {
  return typeof v === "string" && (VERBS as readonly string[]).includes(v);
}

/** How strongly each force acts for a verb. */
export interface Dynamics {
  form: number; // spring toward the verb's target shape (order)
  cohesion: number; // toward neighbours' centre (murmuration)
  align: number; // match neighbours' heading (murmuration)
  separate: number; // keep personal space
  wander: number; // smooth noise (chaos)
  swirl: number; // tangential spin around the voice's centre
  speed: number; // top speed, world units / s
}

export const DYNAMICS: Record<Verb, Dynamics> = {
  rest: { form: 3, cohesion: 0.4, align: 0.8, separate: 0.6, wander: 0.25, swirl: 0.15, speed: 0.9 },
  hold: { form: 10, cohesion: 0.1, align: 0.2, separate: 0.4, wander: 0.04, swirl: 0, speed: 0.8 },
  explore: { form: 1.3, cohesion: 0.9, align: 1.6, separate: 0.9, wander: 0.5, swirl: 0.1, speed: 1.6 },
  coalesce: { form: 4, cohesion: 1.4, align: 0.6, separate: 0.5, wander: 0.08, swirl: 1.4, speed: 1.4 },
  grow: { form: 6, cohesion: 0.2, align: 0.4, separate: 0.5, wander: 0.08, swirl: 0, speed: 1.6 },
  follow: { form: 7, cohesion: 0.3, align: 1.2, separate: 0.7, wander: 0.05, swirl: 0, speed: 2.2 },
  lead: { form: 8, cohesion: 0.3, align: 1.4, separate: 0.7, wander: 0.04, swirl: 0, speed: 2.4 },
  evolve: { form: 4, cohesion: 0.3, align: 0.5, separate: 0.5, wander: 0.12, swirl: 0.2, speed: 1.2 },
  deduce: { form: 5, cohesion: 0.6, align: 0.4, separate: 0.6, wander: 0.1, swirl: 0.3, speed: 1.8 },
  probe: { form: 7, cohesion: 0.2, align: 0.6, separate: 0.5, wander: 0.05, swirl: 0, speed: 2.4 },
  weave: { form: 7, cohesion: 0.2, align: 1.0, separate: 0.6, wander: 0.04, swirl: 0, speed: 2.0 },
  scatter: { form: 0.4, cohesion: 0, align: 0.3, separate: 1.8, wander: 2.2, swirl: 0.4, speed: 2.6 },
};

/** Everything a verb needs to place one particle. */
export interface TargetInput {
  hx: number; hy: number; hz: number; // home position, voice-local (unit body, centred)
  u: number; // this particle's place within its voice, 0..1 (stable)
  seed: number; // per-particle random 0..1
  t: number; // seconds since the voice started this verb
  vs: number; // voice seed 0..1
}

const TAU = Math.PI * 2;

/** Lissajous path a voice can travel along (voice-local units). */
function path(t: number, vs: number, out: number[]) {
  const a = 0.9 + vs * 0.3;
  out[0] = 1.0 * Math.sin(a * t);
  out[1] = 0.55 * Math.sin(2 * a * t + vs * 3);
  out[2] = 0.35 * Math.cos(a * t);
}

const p0 = [0, 0, 0];
const p1 = [0, 0, 0];

/**
 * Where a particle wants to be for a verb, in voice-local units (the voice's
 * body is about radius 1, centred on 0). Writes into out[0..2].
 */
export function target(verb: Verb, q: TargetInput, out: Float32Array | number[]) {
  const { hx, hy, hz, u, seed, t, vs } = q;
  switch (verb) {
    case "explore": {
      // the shape is only a suggestion; the flock carries itself
      out[0] = hx * 0.9 + 0.35 * Math.sin(t * 0.37 + vs * 9);
      out[1] = hy * 0.9 + 0.25 * Math.sin(t * 0.29 + vs * 4);
      out[2] = hz * 0.9;
      return;
    }
    case "coalesce": {
      // gather in from a wider ring, tightening as the voice settles
      const k = 0.62 + 0.5 * Math.exp(-t * 0.8) * (0.5 + seed);
      out[0] = hx * k;
      out[1] = hy * k;
      out[2] = hz * k;
      return;
    }
    case "grow": {
      // a growth front sweeps up from a root at the bottom; beyond it, particles wait at the root
      const front = ((t * 0.45) % 1.5) * 2.2;
      const dist = Math.hypot(hx, hy + 1, hz);
      if (dist < front) {
        const bloom = 1 + 0.08 * Math.max(0, 1 - (front - dist) * 4);
        out[0] = hx * bloom;
        out[1] = hy * bloom;
        out[2] = hz * bloom;
      } else {
        out[0] = hx * 0.08;
        out[1] = -1 + (hy + 1) * 0.06;
        out[2] = hz * 0.08;
      }
      return;
    }
    case "follow": {
      // a ribbon: each particle goes where the head was a moment ago
      path(t * 1.1 - u * 2.2, vs, p0);
      const w = 0.07 + 0.05 * Math.sin(u * 40);
      out[0] = p0[0] + hx * w;
      out[1] = p0[1] + hy * w;
      out[2] = p0[2] + hz * w;
      return;
    }
    case "lead": {
      // a V behind a leader: lag grows with u, and the two wings spread apart
      path(t * 1.3, vs, p0);
      path(t * 1.3 - 0.15, vs, p1);
      const dx = p0[0] - p1[0], dy = p0[1] - p1[1];
      const dl = Math.hypot(dx, dy) || 1;
      const nx = -dy / dl, ny = dx / dl; // perpendicular in screen plane
      const back = u * 0.9;
      const side = (seed < 0.5 ? -1 : 1) * u * 0.55;
      out[0] = p0[0] - (dx / dl) * back + nx * side + hx * 0.04;
      out[1] = p0[1] - (dy / dl) * back + ny * side + hy * 0.04;
      out[2] = p0[2] + hz * 0.04;
      return;
    }
    case "evolve": {
      // spherical harmonics whose orders drift, so the form never repeats exactly
      const r = Math.hypot(hx, hy, hz) || 1;
      const th = Math.acos(Math.max(-1, Math.min(1, hz / r)));
      const ph = Math.atan2(hy, hx);
      const m = 2 + 3 * (0.5 + 0.5 * Math.sin(t * 0.11 + vs * 5));
      const n = 1 + 3 * (0.5 + 0.5 * Math.sin(t * 0.07 + vs * 2));
      const k = 1 + 0.42 * Math.sin(m * th + t * 0.5) * Math.cos(n * ph - t * 0.35);
      out[0] = hx * k;
      out[1] = hy * k;
      out[2] = hz * k;
      return;
    }
    case "deduce": {
      // five hypotheses; every cycle they are eliminated one by one into a single answer
      const K = 5;
      const phase = ((t / 8) % 1) * 1.25; // last 20% of the cycle rests on the answer
      const alive = Math.max(1, K - Math.floor(phase * K));
      let k = Math.floor(seed * K);
      if (k >= alive) k = 0;
      const a = (k / K) * TAU + vs * 6;
      const spread = alive === 1 ? 0 : 0.68;
      out[0] = Math.cos(a) * spread + hx * (alive === 1 ? 0.55 : 0.24);
      out[1] = Math.sin(a) * spread + hy * (alive === 1 ? 0.55 : 0.24);
      out[2] = hz * 0.24;
      return;
    }
    case "probe": {
      // three tendrils reach out along slowly turning directions, then pull back
      let best = -2, bi = 0, tx = 0, ty = 0, tz = 0;
      const r = Math.hypot(hx, hy, hz) || 1;
      for (let i = 0; i < 3; i++) {
        const a = vs * 6 + i * 2.1 + t * 0.15;
        const ex = Math.cos(a), ey = Math.sin(a) * 0.9, ez = Math.sin(a * 0.7) * 0.4;
        const el = Math.hypot(ex, ey, ez);
        const d = (hx * ex + hy * ey + hz * ez) / (r * el);
        if (d > best) { best = d; bi = i; tx = ex / el; ty = ey / el; tz = ez / el; }
      }
      if (best > 0.82) {
        const s = (1 - best) / 0.18; // 0 at the tendril's axis
        const reach = 0.5 + 0.5 * Math.sin(t * 2.0 + bi * 2.1);
        const len = 0.7 + 1.0 * reach * (1 - s);
        out[0] = tx * len + hx * 0.06;
        out[1] = ty * len + hy * 0.06;
        out[2] = tz * len + hz * 0.06;
      } else {
        out[0] = hx * 0.7;
        out[1] = hy * 0.7;
        out[2] = hz * 0.7;
      }
      return;
    }
    case "weave": {
      // two strands braid along a horizontal axis, travelling as they twist
      const strand = seed < 0.5 ? 0 : Math.PI;
      const x = (u * 2 - 1) * 1.15;
      const a = u * TAU * 2.5 - t * 2.2 + strand;
      out[0] = x;
      out[1] = 0.32 * Math.sin(a) + hy * 0.03;
      out[2] = 0.32 * Math.cos(a) + hz * 0.03;
      return;
    }
    case "scatter": {
      out[0] = hx * 1.5;
      out[1] = hy * 1.5;
      out[2] = hz * 1.5;
      return;
    }
    default: {
      out[0] = hx;
      out[1] = hy;
      out[2] = hz;
    }
  }
}
