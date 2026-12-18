export const STATES = ["idle", "listening", "thinking", "executing", "speaking", "error"] as const;
export type PresenceState = (typeof STATES)[number];

export type ThemeName = "default" | "monochrome";

/** Payload accepted by POST /state and ws://127.0.0.1:9420/ws (mirrors server.rs). */
export interface StatePayload {
  state?: PresenceState;
  intensity?: number; // 0..1
  amplitude?: number; // 0..1
  theme?: ThemeName | string;
  label?: string;
  /** v0.2 body language: continuous posture dials (see src/engine/body.ts). */
  body?: Record<string, unknown> | null;
  /** v0.2 one-shot gesture name. */
  gesture?: string;
  /** v0.2 key terms to drift through the lattice once. */
  words?: string[];
  /** v0.3 things being done at once: [{id, verb, weight?, delegated?}] (see docs/MOVEMENT-LANGUAGE.md). */
  voices?: unknown[];
}

/**
 * Every visual parameter the field solver reads. Each state defines a target
 * vector; the engine springs the live vector toward it, so transitions never snap.
 */
export interface FieldParams {
  color: [number, number, number]; // primary node/filament color (linear-ish sRGB 0..1)
  accent: [number, number, number]; // focal node / pulse color
  opacity: number; // global node opacity
  activeFraction: number; // share of the 1,200-node pool that is lit
  radius: number; // base manifold radius (world units)
  breathHz: number; // radial breathing frequency
  breathAmp: number;
  flow: number; // orbital rotation speed (rad/s)
  brownian: number; // per-node micro-motion amplitude
  harmonicAmp: number; // multi-lobe spherical-harmonic deformation
  harmonicOrder: number; // lobe count (complexity)
  harmonicHz: number;
  edgeEps: number; // filament connection threshold
  edgeOpacity: number;
  pulse: number; // traveling light pulses along edges (0..1)
  pulseSpeed: number;
  flatten: number; // listening: collapse toward a Chladni focal plane
  ripple: number; // listening: fast low-amplitude ripples
  crystal: number; // executing: icosahedral facet lock
  fragment: number; // error: decoupled clusters, broken edges
  wave: number; // speaking: concentric radial waves
  ring: number; // halo outer ring pulse strength
  haloStrength: number;
}

type RGB = [number, number, number];
const hex = (h: number): RGB => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255];

export const PALETTE: Record<PresenceState, { color: RGB; accent: RGB }> = {
  idle: { color: hex(0xcbd5e1), accent: hex(0xe2e8f0) },
  listening: { color: hex(0x38bdf8), accent: hex(0xe0f2fe) },
  thinking: { color: hex(0xf59e0b), accent: hex(0xffffff) },
  executing: { color: hex(0x10b981), accent: hex(0x5eead4) },
  speaking: { color: hex(0xf8fafc), accent: hex(0x38bdf8) },
  error: { color: hex(0xef4444), accent: hex(0xfca5a5) },
};

const base: Omit<FieldParams, "color" | "accent"> = {
  opacity: 0.35,
  activeFraction: 0.25,
  radius: 1.0,
  breathHz: 0.2,
  breathAmp: 0.035,
  flow: 0.06,
  brownian: 0.012,
  harmonicAmp: 0.0,
  harmonicOrder: 2,
  harmonicHz: 0.1,
  edgeEps: 0.17,
  edgeOpacity: 0.35,
  pulse: 0,
  pulseSpeed: 0.6,
  flatten: 0,
  ripple: 0,
  crystal: 0,
  fragment: 0,
  wave: 0,
  ring: 0,
  haloStrength: 0.6,
};

export const STATE_PARAMS: Record<PresenceState, Omit<FieldParams, "color" | "accent">> = {
  idle: { ...base },
  listening: {
    ...base,
    opacity: 0.8,
    activeFraction: 0.55,
    radius: 1.1,
    breathHz: 0.5,
    breathAmp: 0.015,
    flow: 0.1,
    brownian: 0.006,
    edgeEps: 0.16,
    edgeOpacity: 0.45,
    flatten: 0.75,
    ripple: 0.05,
    ring: 1,
    haloStrength: 0.8,
  },
  thinking: {
    ...base,
    opacity: 0.9,
    activeFraction: 0.85,
    radius: 1.05,
    breathHz: 1.4,
    breathAmp: 0.02,
    flow: 0.9,
    brownian: 0.01,
    harmonicAmp: 0.22,
    harmonicOrder: 5,
    harmonicHz: 1.4,
    edgeEps: 0.2,
    edgeOpacity: 0.55,
    pulse: 1,
    pulseSpeed: 1.4,
    haloStrength: 0.9,
  },
  executing: {
    ...base,
    opacity: 0.95,
    activeFraction: 0.7,
    radius: 0.95,
    breathHz: 1.0,
    breathAmp: 0.025,
    flow: 0.35,
    brownian: 0,
    edgeEps: 0.19,
    edgeOpacity: 0.6,
    pulse: 0.35,
    pulseSpeed: 1.0,
    crystal: 1,
    haloStrength: 0.85,
  },
  speaking: {
    ...base,
    opacity: 0.9,
    activeFraction: 0.65,
    radius: 1.05,
    breathHz: 0.8,
    breathAmp: 0.01,
    flow: 0.15,
    brownian: 0.004,
    edgeEps: 0.17,
    edgeOpacity: 0.45,
    wave: 1,
    haloStrength: 0.85,
  },
  error: {
    ...base,
    opacity: 0.75,
    activeFraction: 0.45,
    radius: 1.0,
    breathHz: 0.35,
    breathAmp: 0.05,
    flow: 0.03,
    brownian: 0.01,
    edgeEps: 0.15,
    edgeOpacity: 0.3,
    fragment: 1,
    haloStrength: 0.7,
  },
};

/** Desaturate a palette entry for the "monochrome" theme while keeping error legible. */
export function themed(state: PresenceState, theme: ThemeName): { color: RGB; accent: RGB } {
  const p = PALETTE[state];
  if (theme !== "monochrome") return p;
  const mono = (c: RGB, keep: number): RGB => {
    const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const v = 0.55 + 0.45 * l;
    return [v + (c[0] - v) * keep, v + (c[1] - v) * keep, v + (c[2] - v) * keep];
  };
  const keep = state === "error" ? 0.45 : 0.0;
  return { color: mono(p.color, keep), accent: mono(p.accent, keep * 0.5) };
}

export function isPresenceState(s: unknown): s is PresenceState {
  return typeof s === "string" && (STATES as readonly string[]).includes(s);
}
