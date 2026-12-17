import type { FieldParams } from "../types";
import { isVerb, type Verb } from "./motion/verbs";

/**
 * Body language (v0.2).
 *
 * The six states say *what kind of moment* it is. The body dials say *how* the
 * presence is inside that moment: how focused, how fast, how strained, how deep,
 * what it is working on, and whether it is taking in or giving out. Gestures are
 * one-shot motions for single events. See docs/BODY-LANGUAGE.md.
 */

export type Domain = "code" | "docs" | "web" | "design" | "data" | "system" | "agent" | "voice" | "memory";

export interface BodyDials {
  focus: number; // 0 exploring / scattered .. 1 converged on one thing
  tempo: number; // 0 unhurried .. 1 rapid-fire work
  tension: number; // 0 at ease .. 1 strained (recent failures)
  depth: number; // 0 surface .. 1 deep, long deliberation
  confidence: number; // 0 unsure / trying things .. 1 steady
  lean: number; // -1 taking in (read, search) .. +1 giving out (write, speak)
  domain: Domain | null; // what the work is about, shown as a tint
  mind: Verb; // v0.3: how the mind itself is moving (see motion/verbs.ts)
}

export const NEUTRAL_BODY: BodyDials = {
  focus: 0.5,
  tempo: 0.3,
  tension: 0,
  depth: 0.3,
  confidence: 0.6,
  lean: 0,
  domain: null,
  mind: "rest",
};

type RGB = [number, number, number];
const hex = (h: number): RGB => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255];

/** Domain tints. Blended into the state color, never replacing it. */
export const DOMAIN_TINT: Record<Domain, RGB> = {
  code: hex(0x818cf8), // indigo
  docs: hex(0xfde68a), // parchment
  web: hex(0x22d3ee), // cyan
  design: hex(0xf472b6), // pink
  data: hex(0x34d399), // mint
  system: hex(0xfb923c), // ember
  agent: hex(0xc084fc), // violet
  voice: hex(0xf8fafc), // white
  memory: hex(0xa5b4fc), // dusk
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const num = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? clamp(v, lo, hi) : fallback;

/** Parse an untrusted body object from the API. Unknown keys are ignored. */
export function parseBody(raw: unknown, prev: BodyDials = NEUTRAL_BODY): BodyDials {
  if (!raw || typeof raw !== "object") return prev;
  const r = raw as Record<string, unknown>;
  const domain = typeof r.domain === "string" && r.domain in DOMAIN_TINT ? (r.domain as Domain) : r.domain === null || r.domain === "none" ? null : prev.domain;
  return {
    focus: num(r.focus, 0, 1, prev.focus),
    tempo: num(r.tempo, 0, 1, prev.tempo),
    tension: num(r.tension, 0, 1, prev.tension),
    depth: num(r.depth, 0, 1, prev.depth),
    confidence: num(r.confidence, 0, 1, prev.confidence),
    lean: num(r.lean, -1, 1, prev.lean),
    domain,
    mind: isVerb(r.mind) ? r.mind : prev.mind,
  };
}

const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const STRAIN: RGB = hex(0xf43f5e);

/**
 * Bend a state's target parameters by the body dials. Pure: returns a new object.
 * Every change is a multiplier or small offset around the state's own values,
 * so each state keeps its identity and the dials read as posture within it.
 */
export function applyBody(p: FieldParams, b: BodyDials): FieldParams {
  const spread = 0.5 - b.focus; // + exploring, - converged
  const tint = b.domain ? 0.4 : 0;
  const color = b.domain ? mix(p.color, DOMAIN_TINT[b.domain], tint) : p.color;
  const strained = mix(color, STRAIN, b.tension * 0.55);
  return {
    ...p,
    color: strained,
    accent: mix(p.accent, STRAIN, b.tension * 0.45),
    // focus: exploring spreads the manifold out and loosens it; focus pulls it in tight
    radius: p.radius * (1 + 0.16 * spread) * (1 + 0.04 * b.lean),
    brownian: (p.brownian + 0.012 * Math.max(0, spread) + 0.02 * b.tension) * (1.2 - 0.4 * b.confidence),
    edgeEps: p.edgeEps * (1 - 0.2 * spread),
    // tempo: breathing, rotation and pulse travel all speed up together
    breathHz: p.breathHz * (0.7 + 0.9 * b.tempo),
    flow: p.flow * (0.6 + 1.1 * b.tempo) + 0.05 * b.tempo,
    pulseSpeed: p.pulseSpeed * (0.7 + 0.9 * b.tempo),
    // depth: more of the inner lattice lights up and the harmonics grow more complex
    activeFraction: Math.min(1, p.activeFraction * (0.85 + 0.35 * b.depth)),
    harmonicAmp: p.harmonicAmp * (0.6 + 0.9 * b.depth) + 0.04 * b.depth,
    harmonicOrder: p.harmonicOrder + 3 * b.depth,
    // tension: a little fracture creeps in
    fragment: Math.max(p.fragment, 0.3 * b.tension),
    // lean: inhaling (taking in) draws the halo in; exhaling pushes waves outward
    wave: Math.max(p.wave, 0.25 * Math.max(0, b.lean)),
    haloStrength: p.haloStrength * (0.9 + 0.2 * b.confidence),
  };
}

// ------------------------------------------------------------------ gestures

export const GESTURES = ["ripple", "scan", "absorb", "spark", "bud", "flinch", "settle", "bloom"] as const;
export type GestureName = (typeof GESTURES)[number];

/** How long each gesture plays, in seconds. */
const DURATION: Record<GestureName, number> = {
  ripple: 1.4, // wrote or edited something: a ring travels outward through the lattice
  scan: 1.6, // searching: a bright band sweeps across
  absorb: 1.0, // reading: a quick inward pull
  spark: 0.9, // a new thought landed: focal nodes flash
  bud: 2.0, // handing work to a sub-agent: a lobe pushes out and returns
  flinch: 0.8, // a failure: sharp jitter
  settle: 1.2, // recovered: a brief, calm stillness
  bloom: 1.6, // loaded a skill: the halo ring blooms
};

export function isGesture(g: unknown): g is GestureName {
  return typeof g === "string" && (GESTURES as readonly string[]).includes(g);
}

/** Per-frame gesture strengths, each 0..1, plus the phase (0..1) of each. */
export type GestureFrame = Record<GestureName, { amp: number; phase: number; seed: number }>;

export interface ActiveGesture {
  name: GestureName;
  start: number;
  seed: number;
}

/** Envelope: fast attack, smooth release. */
function envelope(phase: number) {
  if (phase <= 0 || phase >= 1) return 0;
  const attack = Math.min(1, phase / 0.12);
  return attack * (1 - phase) * (1 - phase) * 1.3;
}

export function gestureFrame(active: readonly ActiveGesture[], now: number): GestureFrame {
  const out = Object.fromEntries(GESTURES.map((g) => [g, { amp: 0, phase: 0, seed: 0 }])) as GestureFrame;
  for (const g of active) {
    const phase = (now - g.start) / DURATION[g.name];
    const amp = envelope(phase);
    if (amp > out[g.name].amp) out[g.name] = { amp: Math.min(1, amp), phase, seed: g.seed };
  }
  return out;
}

export function liveGestures(active: readonly ActiveGesture[], now: number): ActiveGesture[] {
  return active.filter((g) => now - g.start < DURATION[g.name]);
}
