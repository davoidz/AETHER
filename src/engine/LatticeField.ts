import * as THREE from "three";
import type { FieldParams } from "../types";
import type { GestureFrame } from "./body";
import { Flock, type Effort } from "./motion/Flock";
import { edgeFragment, edgeVertex, nodeFragment, nodeVertex } from "./shaders";

export const NODE_POOL = 1200;
const K_NEIGHBORS = 7;
const TILT = 0.38; // fixed x-axis tilt so the manifold never reads as a flat disc
const PHI = (1 + Math.sqrt(5)) / 2;

/** 20 icosahedron face normals (= normalized dodecahedron vertices). */
const ICOSA_FACES: number[] = (() => {
  const v: number[][] = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) v.push([x, y, z]);
  const a = 1 / PHI;
  for (const s1 of [-1, 1])
    for (const s2 of [-1, 1]) {
      v.push([0, s1 * a, s2 * PHI]);
      v.push([s1 * a, s2 * PHI, 0]);
      v.push([s1 * PHI, 0, s2 * a]);
    }
  return v.flatMap(([x, y, z]) => {
    const l = Math.hypot(x, y, z);
    return [x / l, y / l, z / l];
  });
})();
const ICOSA_INRADIUS_RATIO = 0.7947; // inradius / circumradius

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FrameInput {
  p: FieldParams;
  time: number;
  amplitude: number; // smoothed 0..1
  jitter: number; // error-entry jitter envelope 0..1
  gestures?: GestureFrame; // v0.2 one-shot motions
  effort?: Effort; // v0.3 quality of movement
}

const STILL: Effort = { tempo: 0.3, tension: 0, confidence: 0.6, depth: 0.3 };
const STREAK_LEN = 0.09; // seconds of travel each motion streak shows

/**
 * The node lattice + topological filaments. Geometry is a fixed pool: a Fibonacci
 * sphere (80%) plus inner shells (20%). Every frame the CPU solves node positions
 * from the current FieldParams; filaments come from a precomputed k-nearest
 * candidate set whose visibility depends on the live distance threshold, which is
 * what produces "rewiring" without an O(n²) search per frame.
 */
export class LatticeField {
  readonly group = new THREE.Group();
  readonly nodeMaterial: THREE.ShaderMaterial;
  readonly edgeMaterial: THREE.ShaderMaterial;

  private readonly n = NODE_POOL;
  private readonly dir = new Float32Array(NODE_POOL * 3);
  private readonly rho = new Float32Array(NODE_POOL);
  private readonly theta = new Float32Array(NODE_POOL);
  private readonly phi = new Float32Array(NODE_POOL);
  private readonly seed = new Float32Array(NODE_POOL);
  private readonly rank = new Float32Array(NODE_POOL);
  private readonly cluster = new Uint8Array(NODE_POOL);
  private readonly polyR = new Float32Array(NODE_POOL);

  private readonly pos = new Float32Array(NODE_POOL * 3);
  private readonly home = new Float32Array(NODE_POOL * 3); // where the state's shape puts each node
  readonly flock: Flock;
  private readonly streakGeo = new THREE.BufferGeometry();
  private readonly streakPosAttr: THREE.BufferAttribute;
  private readonly streakAlphaAttr: THREE.BufferAttribute;
  readonly streakMaterial: THREE.ShaderMaterial;
  private readonly alpha = new Float32Array(NODE_POOL);

  private readonly edgeA: Uint16Array;
  private readonly edgeB: Uint16Array;
  private readonly edgePhase: Float32Array;

  private readonly nodeGeo = new THREE.BufferGeometry();
  private readonly edgeGeo = new THREE.BufferGeometry();
  private readonly nodePosAttr: THREE.BufferAttribute;
  private readonly nodeAlphaAttr: THREE.BufferAttribute;
  private readonly edgePosAttr: THREE.BufferAttribute;
  private readonly edgeAlphaAttr: THREE.BufferAttribute;

  constructor(uniforms: { time: THREE.IUniform<number>; pixelRatio: THREE.IUniform<number>; scale: THREE.IUniform<number>; camDist: THREE.IUniform<number> }) {
    const rand = mulberry32(0xae7e1);
    const nShell = Math.floor(this.n * 0.8);
    const golden = Math.PI * (3 - Math.sqrt(5));

    for (let i = 0; i < this.n; i++) {
      let x: number, y: number, z: number, r: number;
      if (i < nShell) {
        y = 1 - ((i + 0.5) / nShell) * 2;
        const rr = Math.sqrt(1 - y * y);
        const a = golden * i;
        x = Math.cos(a) * rr;
        z = Math.sin(a) * rr;
        r = 1;
      } else {
        // inner shells: uniform directions, radius biased outward
        const u = rand() * 2 - 1;
        const a = rand() * Math.PI * 2;
        const rr = Math.sqrt(1 - u * u);
        x = Math.cos(a) * rr;
        y = u;
        z = Math.sin(a) * rr;
        r = 0.35 + 0.55 * Math.sqrt(rand());
      }
      this.dir.set([x, y, z], i * 3);
      this.rho[i] = r;
      this.theta[i] = Math.acos(Math.max(-1, Math.min(1, y)));
      this.phi[i] = Math.atan2(z, x);
      this.seed[i] = rand();
      this.rank[i] = rand();
      // cluster by dominant signed axis (6 clusters) for the error fragmentation
      const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
      this.cluster[i] = ax >= ay && ax >= az ? (x > 0 ? 0 : 1) : ay >= az ? (y > 0 ? 2 : 3) : z > 0 ? 4 : 5;
      let maxDot = -1;
      for (let f = 0; f < 20; f++) {
        const d = x * ICOSA_FACES[f * 3] + y * ICOSA_FACES[f * 3 + 1] + z * ICOSA_FACES[f * 3 + 2];
        if (d > maxDot) maxDot = d;
      }
      this.polyR[i] = (ICOSA_INRADIUS_RATIO / maxDot) * 1.06;
    }

    this.flock = new Flock(this.n, this.seed);

    // k-nearest candidate edges, computed once on base positions
    const pairs = new Set<number>();
    const bx = (i: number) => this.dir[i * 3] * this.rho[i];
    const by = (i: number) => this.dir[i * 3 + 1] * this.rho[i];
    const bz = (i: number) => this.dir[i * 3 + 2] * this.rho[i];
    const best = new Float32Array(K_NEIGHBORS);
    const bestIdx = new Int32Array(K_NEIGHBORS);
    for (let i = 0; i < this.n; i++) {
      best.fill(Infinity);
      bestIdx.fill(-1);
      const xi = bx(i), yi = by(i), zi = bz(i);
      for (let j = 0; j < this.n; j++) {
        if (j === i) continue;
        const dx = bx(j) - xi, dy = by(j) - yi, dz = bz(j) - zi;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < best[K_NEIGHBORS - 1]) {
          let k = K_NEIGHBORS - 1;
          while (k > 0 && best[k - 1] > d) {
            best[k] = best[k - 1];
            bestIdx[k] = bestIdx[k - 1];
            k--;
          }
          best[k] = d;
          bestIdx[k] = j;
        }
      }
      for (let k = 0; k < K_NEIGHBORS; k++) {
        const j = bestIdx[k];
        if (j < 0) continue;
        pairs.add(i < j ? i * 65536 + j : j * 65536 + i);
      }
    }
    const m = pairs.size;
    this.edgeA = new Uint16Array(m);
    this.edgeB = new Uint16Array(m);
    this.edgePhase = new Float32Array(m);
    let e = 0;
    for (const key of pairs) {
      this.edgeA[e] = Math.floor(key / 65536);
      this.edgeB[e] = key % 65536;
      this.edgePhase[e] = rand();
      e++;
    }

    // --- node geometry
    const size = new Float32Array(this.n);
    const focal = new Float32Array(this.n);
    for (let i = 0; i < this.n; i++) {
      const isFocal = this.seed[i] > 0.93;
      focal[i] = isFocal ? 1 : 0;
      size[i] = (isFocal ? 0.075 : 0.032 + 0.02 * this.seed[i]) * (this.rho[i] < 1 ? 0.8 : 1);
    }
    this.nodePosAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.nodeAlphaAttr = new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage);
    this.nodeGeo.setAttribute("position", this.nodePosAttr);
    this.nodeGeo.setAttribute("aAlpha", this.nodeAlphaAttr);
    this.nodeGeo.setAttribute("aSize", new THREE.BufferAttribute(size, 1));
    this.nodeGeo.setAttribute("aFocal", new THREE.BufferAttribute(focal, 1));
    this.nodeGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 3);

    const premultipliedAdditive = {
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    } as const;

    this.nodeMaterial = new THREE.ShaderMaterial({
      vertexShader: nodeVertex,
      fragmentShader: nodeFragment,
      uniforms: {
        uColor: { value: new THREE.Color() },
        uAccent: { value: new THREE.Color() },
        uOpacity: { value: 1 },
        uPixelRatio: uniforms.pixelRatio,
        uScale: uniforms.scale,
        uCamDist: uniforms.camDist,
      },
      ...premultipliedAdditive,
    });
    const points = new THREE.Points(this.nodeGeo, this.nodeMaterial);
    points.frustumCulled = false;
    points.renderOrder = 2;

    // --- edge geometry (2 verts per candidate edge)
    const ePos = new Float32Array(m * 6);
    const eAlpha = new Float32Array(m * 2);
    const eT = new Float32Array(m * 2);
    const ePh = new Float32Array(m * 2);
    for (let k = 0; k < m; k++) {
      eT[k * 2] = 0;
      eT[k * 2 + 1] = 1;
      ePh[k * 2] = ePh[k * 2 + 1] = this.edgePhase[k];
    }
    this.edgePosAttr = new THREE.BufferAttribute(ePos, 3).setUsage(THREE.DynamicDrawUsage);
    this.edgeAlphaAttr = new THREE.BufferAttribute(eAlpha, 1).setUsage(THREE.DynamicDrawUsage);
    this.edgeGeo.setAttribute("position", this.edgePosAttr);
    this.edgeGeo.setAttribute("aAlpha", this.edgeAlphaAttr);
    this.edgeGeo.setAttribute("aT", new THREE.BufferAttribute(eT, 1));
    this.edgeGeo.setAttribute("aPhase", new THREE.BufferAttribute(ePh, 1));

    this.edgeMaterial = new THREE.ShaderMaterial({
      vertexShader: edgeVertex,
      fragmentShader: edgeFragment,
      uniforms: {
        uColor: { value: new THREE.Color() },
        uAccent: { value: new THREE.Color() },
        uOpacity: { value: 1 },
        uTime: uniforms.time,
        uPulse: { value: 0 },
        uPulseSpeed: { value: 1 },
      },
      ...premultipliedAdditive,
    });
    const lines = new THREE.LineSegments(this.edgeGeo, this.edgeMaterial);
    lines.frustumCulled = false;
    lines.renderOrder = 1;

    // motion streaks: one short trail per node, along its velocity (murmuration)
    const sPos = new Float32Array(this.n * 6);
    const sAl = new Float32Array(this.n * 2);
    const sT = new Float32Array(this.n * 2);
    const sPh = new Float32Array(this.n * 2);
    for (let i = 0; i < this.n; i++) sT[i * 2 + 1] = 1;
    this.streakPosAttr = new THREE.BufferAttribute(sPos, 3).setUsage(THREE.DynamicDrawUsage);
    this.streakAlphaAttr = new THREE.BufferAttribute(sAl, 1).setUsage(THREE.DynamicDrawUsage);
    this.streakGeo.setAttribute("position", this.streakPosAttr);
    this.streakGeo.setAttribute("aAlpha", this.streakAlphaAttr);
    this.streakGeo.setAttribute("aT", new THREE.BufferAttribute(sT, 1));
    this.streakGeo.setAttribute("aPhase", new THREE.BufferAttribute(sPh, 1));
    this.streakMaterial = new THREE.ShaderMaterial({
      vertexShader: edgeVertex,
      fragmentShader: edgeFragment,
      uniforms: {
        uColor: { value: new THREE.Color() },
        uAccent: { value: new THREE.Color() },
        uOpacity: { value: 1 },
        uTime: uniforms.time,
        uPulse: { value: 0 },
        uPulseSpeed: { value: 1 },
      },
      ...premultipliedAdditive,
    });
    const streaks = new THREE.LineSegments(this.streakGeo, this.streakMaterial);
    streaks.frustumCulled = false;
    streaks.renderOrder = 1;

    this.group.add(lines, streaks, points);
  }

  get edgeCount() {
    return this.edgeA.length;
  }

  private yaw = 0;

  update({ p, time: t, amplitude: amp, jitter, gestures: g, effort = STILL }: FrameInput, dt: number) {
    this.yaw += p.flow * dt;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const ct = Math.cos(TILT), st = Math.sin(TILT);
    const TAU = Math.PI * 2;

    const breath = 1 + p.breathAmp * Math.sin(TAU * p.breathHz * t);
    const ord = Math.max(1, p.harmonicOrder);
    const o0 = Math.floor(ord), oF = ord - o0, o1 = o0 + 1;
    const hPhase = TAU * p.harmonicHz * 0.35 * t;
    const fragOffset = p.fragment * 0.3 * p.radius;
    const warn = 1 - p.fragment * 0.35 * (0.5 + 0.5 * Math.sin(TAU * 0.5 * t));
    const waveAmp = p.wave * (0.025 + 0.16 * amp);
    const rippleAmp = p.ripple * (0.35 + amp);
    const chladniAmp = p.flatten * (0.05 + 0.1 * amp);
    const flat = 1 - 0.82 * p.flatten;
    const jit = jitter * 0.09;
    const af = p.activeFraction;

    // gestures (v0.2): each is 0 when not playing
    const absorb = g ? 1 - 0.14 * g.absorb.amp : 1;
    const budAmp = g ? g.bud.amp * 0.6 * p.radius : 0;
    const budCluster = g ? Math.floor(g.bud.seed * 6) : -1;
    const rippleAmp2 = g ? g.ripple.amp * 0.2 : 0;
    const rippleFront = g ? g.ripple.phase * Math.PI : 0;
    const scanAmp = g ? g.scan.amp : 0;
    const scanY = g ? (g.scan.phase * 2.4 - 1.2) * p.radius : 0;
    const sparkAmp = g ? g.spark.amp : 0;
    const calm = g ? 1 - g.settle.amp : 1;

    for (let i = 0; i < this.n; i++) {
      const i3 = i * 3;
      const dx = this.dir[i3], dy = this.dir[i3 + 1], dz = this.dir[i3 + 2];
      const s = this.seed[i];
      let rho = this.rho[i];

      // executing: snap inner shells to 3 discrete radii (crystalline layering)
      if (p.crystal > 0.001 && rho < 1) rho += (Math.round(rho * 3) / 3 - rho) * p.crystal;

      let r = rho * p.radius * breath * absorb;

      // thinking: multi-lobed harmonic deformation, blended between integer orders (seam-free)
      if (p.harmonicAmp > 0.001) {
        const th = this.theta[i], ph = this.phi[i];
        const h0 = Math.sin(o0 * th + hPhase) * Math.cos(o0 * ph - hPhase * 0.7);
        const h1 = Math.sin(o1 * th - hPhase * 0.8) * Math.cos(o1 * ph + hPhase * 0.5);
        r *= 1 + p.harmonicAmp * (h0 * (1 - oF) + h1 * oF);
      }

      // executing: icosahedral facet lock
      if (p.crystal > 0.001) r *= 1 + (this.polyR[i] - 1) * p.crystal;

      let x = dx * r, y = dy * r, z = dz * r;

      // bud: one cluster pushes out as a lobe (handing work to a sub-agent)
      if (budAmp > 0.0005 && this.cluster[i] === budCluster) {
        x += dx * budAmp;
        y += dy * budAmp;
        z += dz * budAmp;
      }

      // error: push the six axis-clusters apart
      if (fragOffset > 0.0005) {
        const c = this.cluster[i];
        const sign = c % 2 === 0 ? 1 : -1;
        if (c < 2) x += sign * fragOffset;
        else if (c < 4) y += sign * fragOffset;
        else z += sign * fragOffset;
      }

      // Brownian micro-motion (smooth, seeded) + error jitter
      if (p.brownian > 0.0001 || jit > 0.0001) {
        const b = p.brownian * calm + jit * (0.5 + 0.5 * Math.sin(t * 47 + s * 91));
        x += b * Math.sin(t * 1.3 + s * 61.7);
        y += b * Math.sin(t * 1.1 + s * 23.3);
        z += b * Math.sin(t * 0.9 + s * 47.1);
      }

      // rotate: yaw (flow) then fixed tilt
      let wx = x * cy + z * sy;
      let wz = -x * sy + z * cy;
      let wy = y * ct - wz * st;
      wz = y * st + wz * ct;

      // listening: collapse toward the horizontal focal plane, then a Chladni plate pattern + ripples
      if (p.flatten > 0.001) {
        wy *= flat;
        const u = wx / (p.radius * 1.1), v = wz / (p.radius * 1.1);
        const n1 = 3, m1 = 5;
        const ch = Math.cos(n1 * Math.PI * u) * Math.cos(m1 * Math.PI * v) - Math.cos(m1 * Math.PI * u) * Math.cos(n1 * Math.PI * v);
        const dist = Math.sqrt(wx * wx + wz * wz);
        wy += ch * chladniAmp * Math.sin(t * 9) + rippleAmp * Math.sin(dist * 18 - t * 14);
      }

      // speaking: concentric waves travelling outward from the view-center
      if (waveAmp > 0.0005) {
        const len = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
        const arc = Math.acos(Math.max(-1, Math.min(1, wz / len)));
        const k = 1 + waveAmp * Math.sin(arc * 6 + (1 - rho) * 4 - t * 8);
        wx *= k;
        wy *= k;
        wz *= k;
      }

      // ripple: a single ring travels outward from the view-center (wrote something)
      if (rippleAmp2 > 0.0005) {
        const len = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
        const arc = Math.acos(Math.max(-1, Math.min(1, wz / len)));
        const d = arc - rippleFront;
        const k = 1 + rippleAmp2 * Math.exp(-d * d * 18);
        wx *= k;
        wy *= k;
        wz *= k;
      }

      this.home[i3] = wx;
      this.home[i3 + 1] = wy;
      this.home[i3 + 2] = wz;

      // activation: rank-ordered smooth fade so node count changes continuously
      const rk = this.rank[i];
      const on = Math.min(1, Math.max(0, (af - rk) / 0.04 + 0.5));
      let glow = 1;
      // scan: a bright band sweeps top to bottom (searching)
      if (scanAmp > 0.001) {
        const dy2 = (wy - scanY) / (0.18 * p.radius);
        glow += 3 * scanAmp * Math.exp(-dy2 * dy2);
      }
      // spark: the brightest nodes flash (a new thought landed)
      if (sparkAmp > 0.001 && s > 0.8) glow += 2.5 * sparkAmp;
      this.alpha[i] = on * warn * glow;
    }
    // v0.3: the shape above is only where each node is drawn to; the flock moves it there
    this.flock.step(this.home, Math.max(1e-3, dt), t, p.radius, effort);
    this.pos.set(this.flock.pos);
    this.writeStreaks(p.radius);
    this.nodePosAttr.needsUpdate = true;
    this.nodeAlphaAttr.needsUpdate = true;

    // filaments
    const eps = p.edgeEps * p.radius;
    const ePos = this.edgePosAttr.array as Float32Array;
    const eAl = this.edgeAlphaAttr.array as Float32Array;
    const rewire = p.pulse * 0.4;
    for (let k = 0; k < this.edgeA.length; k++) {
      const a = this.edgeA[k], b = this.edgeB[k];
      const aa = this.alpha[a], ab = this.alpha[b];
      const a3 = a * 3, b3 = b * 3;
      const k6 = k * 6;
      ePos[k6] = this.pos[a3];
      ePos[k6 + 1] = this.pos[a3 + 1];
      ePos[k6 + 2] = this.pos[a3 + 2];
      ePos[k6 + 3] = this.pos[b3];
      ePos[k6 + 4] = this.pos[b3 + 1];
      ePos[k6 + 5] = this.pos[b3 + 2];
      let al = 0;
      const m = aa < ab ? aa : ab;
      if (m > 0.01) {
        const ddx = this.pos[a3] - this.pos[b3];
        const ddy = this.pos[a3 + 1] - this.pos[b3 + 1];
        const ddz = this.pos[a3 + 2] - this.pos[b3 + 2];
        const d = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
        // thinking: per-edge threshold oscillation = rapid rewiring
        const ph = this.edgePhase[k];
        const e = rewire > 0.001 ? eps * (1 + rewire * Math.sin(t * 3.1 + ph * 40)) : eps;
        if (d < e) {
          const f = 1 - d / e;
          al = f * f * m;
          if (p.fragment > 0.001 && this.cluster[a] !== this.cluster[b]) al *= 1 - p.fragment;
        }
      }
      eAl[k * 2] = eAl[k * 2 + 1] = al;
    }
    this.edgePosAttr.needsUpdate = true;
    this.edgeAlphaAttr.needsUpdate = true;

    // material uniforms
    const nu = this.nodeMaterial.uniforms;
    (nu.uColor.value as THREE.Color).setRGB(p.color[0], p.color[1], p.color[2]);
    (nu.uAccent.value as THREE.Color).setRGB(p.accent[0], p.accent[1], p.accent[2]);
    nu.uOpacity.value = p.opacity;
    const eu = this.edgeMaterial.uniforms;
    (eu.uColor.value as THREE.Color).setRGB(p.color[0], p.color[1], p.color[2]);
    (eu.uAccent.value as THREE.Color).setRGB(p.accent[0], p.accent[1], p.accent[2]);
    eu.uOpacity.value = p.edgeOpacity * p.opacity;
    eu.uPulse.value = p.pulse;
    eu.uPulseSpeed.value = p.pulseSpeed;
    const su = this.streakMaterial.uniforms;
    (su.uColor.value as THREE.Color).setRGB(p.color[0], p.color[1], p.color[2]);
    (su.uAccent.value as THREE.Color).setRGB(p.accent[0], p.accent[1], p.accent[2]);
    su.uOpacity.value = 0.55 * p.opacity;
  }

  private writeStreaks(radius: number) {
    const sp = this.streakPosAttr.array as Float32Array;
    const sa = this.streakAlphaAttr.array as Float32Array;
    const v = this.flock.vel;
    const inv = 1 / Math.max(0.2, radius);
    for (let i = 0; i < this.n; i++) {
      const i3 = i * 3, i6 = i * 6;
      const vx = v[i3], vy = v[i3 + 1], vz = v[i3 + 2];
      sp[i6] = this.pos[i3];
      sp[i6 + 1] = this.pos[i3 + 1];
      sp[i6 + 2] = this.pos[i3 + 2];
      sp[i6 + 3] = this.pos[i3] - vx * STREAK_LEN;
      sp[i6 + 4] = this.pos[i3 + 1] - vy * STREAK_LEN;
      sp[i6 + 5] = this.pos[i3 + 2] - vz * STREAK_LEN;
      const speed = Math.sqrt(vx * vx + vy * vy + vz * vz) * inv;
      sa[i * 2] = this.alpha[i] * Math.min(1, speed * 1.4);
      sa[i * 2 + 1] = 0;
    }
    this.streakPosAttr.needsUpdate = true;
    this.streakAlphaAttr.needsUpdate = true;
  }

  dispose() {
    this.nodeGeo.dispose();
    this.edgeGeo.dispose();
    this.nodeMaterial.dispose();
    this.edgeMaterial.dispose();
    this.streakGeo.dispose();
    this.streakMaterial.dispose();
  }
}
