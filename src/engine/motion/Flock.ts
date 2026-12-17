import { DYNAMICS, target, type Verb } from "./verbs";

/**
 * The living body (v0.3). Every node is a particle with its own velocity. Each
 * frame it is pulled toward the shape its voice's verb draws, steered by its
 * neighbours the way starlings are (cohesion, alignment, separation), and
 * nudged by smooth noise. Order and chaos are no longer two modes: they are
 * the balance of those forces, and every verb sets that balance differently.
 *
 * The body can split into voices, one per thing it is doing at once. The core
 * voice is the mind; side voices bud off around it, each moving in its own way,
 * and flow back in when they finish.
 */

export interface Activity {
  id: string;
  verb: Verb;
  weight?: number; // share of the body, default 0.2
  delegated?: boolean; // a sub-agent: always gets its own voice
}

export interface Effort {
  tempo: number; // sudden <-> sustained (Laban: Time)
  tension: number; // bound <-> free (Laban: Flow)
  confidence: number; // direct <-> indirect (Laban: Space)
  depth: number; // strong <-> light (Laban: Weight)
}

interface Voice {
  id: string;
  verb: Verb;
  start: number;
  seed: number;
  target: number; // wanted share of the body
  w: number; // eased share
  ax: number; ay: number; az: number; // eased anchor (world)
  scale: number; // eased size relative to the body radius
  slot: number; // 0 = core, 1..3 = ring positions
  alive: boolean;
}

const MAX_SIDES = 3;
const SIDE_ANGLES = [0, -0.55, Math.PI + 0.55, Math.PI / 2]; // radians, by slot
const GRID = 28;
const GRID_HALF = 2.2;
const CELL = (GRID_HALF * 2) / GRID;
const MAX_NEIGH = 10;

function hash01(i: number) {
  let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

export class Flock {
  readonly pos: Float32Array;
  readonly vel: Float32Array;
  private readonly band: Float32Array; // stable 0..1 key that assigns a node to a voice
  private readonly seed: Float32Array;
  private readonly cellOf: Int32Array;
  private readonly cellStart = new Int32Array(GRID * GRID * GRID + 1);
  private readonly cellFill = new Int32Array(GRID * GRID * GRID);
  private readonly sorted: Int32Array;
  private readonly tmp = new Float32Array(3);
  private voices: Voice[] = [];
  private inited = false;
  private t = 0;

  constructor(private readonly n: number, seeds: Float32Array) {
    this.pos = new Float32Array(n * 3);
    this.vel = new Float32Array(n * 3);
    this.band = new Float32Array(n);
    this.seed = seeds;
    this.cellOf = new Int32Array(n);
    this.sorted = new Int32Array(n);
    for (let i = 0; i < n; i++) this.band[i] = hash01(i + 17);
    this.voices = [this.newVoice("core", "rest", 0, 1)];
  }

  private newVoice(id: string, verb: Verb, slot: number, target: number): Voice {
    return { id, verb, start: this.t, seed: Math.random(), target, w: slot === 0 ? 1 : 0, ax: 0, ay: 0, az: 0, scale: slot === 0 ? 1 : 0.2, slot, alive: true };
  }

  /** What the body is doing: the mind's own verb, plus whatever runs alongside it. */
  setActivity(mind: Verb, activities: readonly Activity[]) {
    let coreVerb = mind;
    let sides = activities.slice(0, MAX_SIDES);
    // doing one thing: the whole body does it. Several: the body divides.
    if (sides.length === 1 && !sides[0].delegated) {
      coreVerb = sides[0].verb;
      sides = [];
    }
    const core = this.voices[0];
    if (core.verb !== coreVerb) Object.assign(core, { verb: coreVerb, start: this.t });

    const keep = new Set(sides.map((s) => s.id));
    for (const v of this.voices.slice(1)) if (!keep.has(v.id)) v.alive = false;
    const used = new Set(this.voices.filter((v) => v.alive && v.slot > 0).map((v) => v.slot));
    for (const s of sides) {
      const existing = this.voices.find((v) => v.id === s.id && v.alive);
      const share = Math.min(0.3, Math.max(0.08, s.weight ?? 0.2));
      if (existing) {
        if (existing.verb !== s.verb) Object.assign(existing, { verb: s.verb, start: this.t });
        existing.target = share;
        continue;
      }
      const slot = [1, 2, 3].find((k) => !used.has(k));
      if (slot === undefined) continue;
      used.add(slot);
      this.voices.push(this.newVoice(s.id, s.verb, slot, share));
    }
  }

  get coreVerb(): Verb {
    return this.voices[0].verb;
  }

  /** Advance the simulation. `home` is the state's shape in world space; radius is its size. */
  step(home: Float32Array, dt: number, time: number, radius: number, effort: Effort) {
    this.t = time;
    const n = this.n;
    if (!this.inited) {
      this.pos.set(home);
      this.inited = true;
    }
    this.easeVoices(dt, radius);
    this.buildGrid();

    const voices = this.voices;
    const total = voices.reduce((a, v) => a + v.w, 0) || 1;
    const bounds: number[] = [];
    let acc = 0;
    for (const v of voices) {
      bounds.push(acc / total);
      acc += v.w;
    }
    bounds.push(1);

    const tempoK = 0.6 + 1.2 * effort.tempo;
    const wanderK = 1.3 - 0.8 * effort.confidence;
    const extraDrag = 0.6 + 2.2 * effort.tension;
    const jitter = 0.9 * effort.tension;
    const tgt = this.tmp;
    const R = radius;
    const neighR = 0.17 * R, neighR2 = neighR * neighR;
    const sepR = 0.065 * R;

    for (let i = 0; i < n; i++) {
      const b = this.band[i];
      let vi = 0;
      while (vi < voices.length - 1 && b >= bounds[vi + 1]) vi++;
      const v = voices[vi];
      const width = bounds[vi + 1] - bounds[vi] || 1;
      const u = Math.min(0.999, Math.max(0, (b - bounds[vi]) / width));
      const d = DYNAMICS[v.verb];
      const i3 = i * 3;
      const px = this.pos[i3], py = this.pos[i3 + 1], pz = this.pos[i3 + 2];
      const vx = this.vel[i3], vy = this.vel[i3 + 1], vz = this.vel[i3 + 2];
      const s = this.seed[i];

      // 1. the verb's shape, in this voice's place and size
      target(v.verb, { hx: home[i3] / R, hy: home[i3 + 1] / R, hz: home[i3 + 2] / R, u, seed: s, t: time - v.start, vs: v.seed }, tgt);
      const k = d.form * tempoK;
      let ax = k * (v.ax + tgt[0] * v.scale * R - px);
      let ay = k * (v.ay + tgt[1] * v.scale * R - py);
      let az = k * (v.az + tgt[2] * v.scale * R - pz);

      // 2. the murmuration: neighbours in the same voice
      if (d.cohesion + d.align + d.separate > 0) {
        let cx = 0, cy = 0, cz = 0, mx = 0, my = 0, mz = 0, sx = 0, sy = 0, sz = 0, cnt = 0;
        const gx = this.cellIndex(px), gy = this.cellIndex(py), gz = this.cellIndex(pz);
        outer: for (let ox = -1; ox <= 1; ox++)
          for (let oy = -1; oy <= 1; oy++)
            for (let oz = -1; oz <= 1; oz++) {
              const x = gx + ox, y = gy + oy, z = gz + oz;
              if (x < 0 || y < 0 || z < 0 || x >= GRID || y >= GRID || z >= GRID) continue;
              const c = (x * GRID + y) * GRID + z;
              for (let q = this.cellStart[c]; q < this.cellStart[c + 1]; q++) {
                const j = this.sorted[q];
                if (j === i) continue;
                const j3 = j * 3;
                const dx = px - this.pos[j3], dy = py - this.pos[j3 + 1], dz = pz - this.pos[j3 + 2];
                const dd = dx * dx + dy * dy + dz * dz;
                if (dd > neighR2) continue;
                cx += this.pos[j3]; cy += this.pos[j3 + 1]; cz += this.pos[j3 + 2];
                mx += this.vel[j3]; my += this.vel[j3 + 1]; mz += this.vel[j3 + 2];
                const dist = Math.sqrt(dd) || 1e-4;
                if (dist < sepR) {
                  const f = (sepR - dist) / (sepR * dist);
                  sx += dx * f; sy += dy * f; sz += dz * f;
                }
                if (++cnt >= MAX_NEIGH) break outer;
              }
            }
        if (cnt > 0) {
          const inv = 1 / cnt;
          ax += d.cohesion * 3 * (cx * inv - px) + d.align * 2 * (mx * inv - vx) + d.separate * 6 * sx;
          ay += d.cohesion * 3 * (cy * inv - py) + d.align * 2 * (my * inv - vy) + d.separate * 6 * sy;
          az += d.cohesion * 3 * (cz * inv - pz) + d.align * 2 * (mz * inv - vz) + d.separate * 6 * sz;
        }
      }

      // 3. wandering, spin, and the tremor of strain
      const w = d.wander * wanderK * R * 2.2;
      ax += w * (Math.sin(time * 0.71 + s * 31.7) + Math.sin(time * 1.37 + s * 17.3));
      ay += w * (Math.sin(time * 0.83 + s * 23.1) + Math.sin(time * 1.19 + s * 41.9));
      az += w * (Math.sin(time * 0.67 + s * 11.3) + Math.sin(time * 1.51 + s * 29.5));
      if (d.swirl > 0) {
        ax += -d.swirl * 1.6 * (py - v.ay);
        ay += d.swirl * 1.6 * (px - v.ax);
      }
      if (jitter > 0.01) {
        ax += jitter * R * 6 * Math.sin(time * 37 + s * 91);
        ay += jitter * R * 6 * Math.sin(time * 41 + s * 53);
      }

      // integrate: damped, speed-limited
      const drag = 2 * Math.sqrt(k) * 0.75 + extraDrag;
      const damp = 1 / (1 + drag * dt);
      let nvx = (vx + ax * dt) * damp, nvy = (vy + ay * dt) * damp, nvz = (vz + az * dt) * damp;
      const maxV = d.speed * (0.6 + 0.8 * effort.tempo) * R;
      const sp = Math.hypot(nvx, nvy, nvz);
      if (sp > maxV) {
        const f = maxV / sp;
        nvx *= f; nvy *= f; nvz *= f;
      }
      this.vel[i3] = nvx; this.vel[i3 + 1] = nvy; this.vel[i3 + 2] = nvz;
      this.pos[i3] = px + nvx * dt;
      this.pos[i3 + 1] = py + nvy * dt;
      this.pos[i3 + 2] = pz + nvz * dt;
    }
  }

  /** Ease each voice's share, place and size; drop voices that have flowed back in. */
  private easeVoices(dt: number, R: number) {
    const sides = this.voices.slice(1);
    const sideShare = sides.filter((v) => v.alive).reduce((a, v) => a + v.target, 0);
    const core = this.voices[0];
    core.target = Math.max(0.4, 1 - sideShare);
    const e = 1 - Math.exp(-dt * 1.6);
    for (const v of this.voices) {
      const want = v.alive ? v.target : 0;
      v.w += (want - v.w) * e;
      let tx = 0, ty = 0, tscale = 0.5 + 0.5 * core.w;
      if (v.slot > 0) {
        const a = SIDE_ANGLES[v.slot];
        const out = v.alive ? 1.25 : 0.2; // finished voices drift home as they shrink
        tx = Math.cos(a) * R * out;
        ty = Math.sin(a) * R * out * 0.9;
        tscale = v.alive ? 0.34 : 0.2;
      }
      v.ax += (tx - v.ax) * e;
      v.ay += (ty - v.ay) * e;
      v.az += (0 - v.az) * e;
      v.scale += (tscale - v.scale) * e;
    }
    this.voices = [core, ...sides.filter((v) => v.alive || v.w > 0.01)];
  }

  private cellIndex(x: number) {
    const c = Math.floor((x + GRID_HALF) / CELL);
    return c < 0 ? 0 : c >= GRID ? GRID - 1 : c;
  }

  /** Counting sort of particles into a uniform grid, for neighbour lookups. */
  private buildGrid() {
    const n = this.n;
    this.cellStart.fill(0);
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      const c = (this.cellIndex(this.pos[i3]) * GRID + this.cellIndex(this.pos[i3 + 1])) * GRID + this.cellIndex(this.pos[i3 + 2]);
      this.cellOf[i] = c;
      this.cellStart[c + 1]++;
    }
    for (let c = 0; c < GRID * GRID * GRID; c++) this.cellStart[c + 1] += this.cellStart[c];
    this.cellFill.set(this.cellStart.subarray(0, GRID * GRID * GRID));
    for (let i = 0; i < n; i++) this.sorted[this.cellFill[this.cellOf[i]]++] = i;
  }
}
