import * as THREE from "three";
import { STATE_PARAMS, themed, type FieldParams, type PresenceState, type ThemeName } from "../types";
import { LatticeField } from "./LatticeField";
import type { Activity } from "./motion/Flock";
import {
  applyBody,
  gestureFrame,
  liveGestures,
  NEUTRAL_BODY,
  type ActiveGesture,
  type BodyDials,
  type GestureName,
} from "./body";
import { haloFragment, haloVertex } from "./shaders";

const FOV = 35;
const CAM_DIST = 5.4;
const VIEW_HALF = Math.tan(THREE.MathUtils.degToRad(FOV / 2)) * CAM_DIST; // world half-height at z=0

/** Flat scalar view of FieldParams so the spring can run over one Float32Array. */
const SCALAR_KEYS = [
  "opacity", "activeFraction", "radius", "breathHz", "breathAmp", "flow", "brownian",
  "harmonicAmp", "harmonicOrder", "harmonicHz", "edgeEps", "edgeOpacity", "pulse", "pulseSpeed",
  "flatten", "ripple", "crystal", "fragment", "wave", "ring", "haloStrength",
] as const satisfies readonly (keyof FieldParams)[];
const NS = SCALAR_KEYS.length;
const DIM = NS + 6; // + color(3) + accent(3)

function pack(p: FieldParams, out: Float32Array) {
  for (let i = 0; i < NS; i++) out[i] = p[SCALAR_KEYS[i]] as number;
  out.set(p.color, NS);
  out.set(p.accent, NS + 3);
}
function unpack(v: Float32Array, out: FieldParams) {
  for (let i = 0; i < NS; i++) (out[SCALAR_KEYS[i]] as number) = v[i];
  out.color = [v[NS], v[NS + 1], v[NS + 2]];
  out.accent = [v[NS + 3], v[NS + 4], v[NS + 5]];
}

export interface Target {
  state: PresenceState;
  intensity: number;
  theme: ThemeName;
  body: BodyDials;
}

function targetParams(t: Target): FieldParams {
  return applyBody(stateParams(t), t.body);
}

function stateParams({ state, intensity, theme }: Target): FieldParams {
  const s = STATE_PARAMS[state];
  const c = themed(state, theme);
  const k = Math.min(1, Math.max(0, intensity));
  // intensity scales node count, connection radius and harmonic complexity
  return {
    ...s,
    ...c,
    activeFraction: Math.min(1, s.activeFraction * (0.6 + 0.8 * k)),
    edgeEps: s.edgeEps * (0.85 + 0.3 * k),
    harmonicAmp: s.harmonicAmp * (0.5 + k),
    harmonicOrder: s.harmonicOrder + (s.harmonicAmp > 0 ? 2 * k : 0),
    flow: s.flow * (0.7 + 0.6 * k),
  };
}

export class SceneManager {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 50);
  private readonly field: LatticeField;
  private readonly halo: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly shared = {
    time: { value: 0 },
    pixelRatio: { value: 1 },
    scale: { value: 1 },
    camDist: { value: CAM_DIST },
  };

  // spring state (critically damped, ~600 ms settle)
  private readonly cur = new Float32Array(DIM);
  private readonly vel = new Float32Array(DIM);
  private readonly tgt = new Float32Array(DIM);
  private readonly live: FieldParams = {
    ...targetParams({ state: "idle", intensity: 0.5, theme: "default", body: NEUTRAL_BODY }),
  };
  private omega = 10;

  private target: Target = { state: "idle", intensity: 0.5, theme: "default", body: NEUTRAL_BODY };
  private gestures: ActiveGesture[] = [];
  private activities: readonly Activity[] = [];
  private ampTarget = 0;
  private ampSmoothed = 0;
  private lastAmpAt = -1e9;
  private stateEnteredAt = 0;

  private running = false;
  private raf = 0;
  private lastFrame = 0;
  private lastTick = 0;
  private t0 = performance.now();

  /** Fires every rendered frame (used by the dev overlay to show fps). */
  onFrame?: (fps: number) => void;
  private fpsAcc = 0;
  private fpsCount = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: "low-power",
    });
    this.renderer.setClearColor(0x000000, 0);

    this.camera.position.set(0, 0, CAM_DIST);
    this.camera.lookAt(0, 0, 0);

    const haloMat = new THREE.ShaderMaterial({
      vertexShader: haloVertex,
      fragmentShader: haloFragment,
      uniforms: {
        uColor: { value: new THREE.Color() },
        uStrength: { value: 0.6 },
        uRing: { value: 0 },
        uTime: this.shared.time,
        uRadius: { value: 1 / VIEW_HALF },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.halo = new THREE.Mesh(new THREE.PlaneGeometry(VIEW_HALF * 2, VIEW_HALF * 2), haloMat);
    this.halo.renderOrder = 0;
    this.scene.add(this.halo);

    this.field = new LatticeField(this.shared);
    this.scene.add(this.field.group);

    pack(this.live, this.cur);
    pack(this.live, this.tgt);

    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
    document.addEventListener("visibilitychange", () => (document.hidden ? this.stop() : this.start()));
  }

  get isActive() {
    const s = this.target.state;
    // the flock is always alive, so only a truly idle, resting body drops to 30 fps
    return s !== "idle" || this.target.body.mind !== "rest" || this.activities.length > 0;
  }

  get state(): PresenceState {
    return this.target.state;
  }

  setTarget(next: Partial<Target>) {
    const prev = this.target.state;
    this.target = { ...this.target, ...next };
    if (next.state && next.state !== prev) {
      this.stateEnteredAt = this.now();
      // faster spring into error / executing (crisp), softer elsewhere
      this.omega = next.state === "executing" || next.state === "error" ? 13 : 9;
    }
    pack(targetParams(this.target), this.tgt);
    if (next.body) this.field.flock.setActivity(this.target.body.mind, this.activities);
  }

  get body(): BodyDials {
    return this.target.body;
  }

  /** v0.3: the things being done at once besides thinking; each may become its own voice. */
  setActivities(activities: readonly Activity[]) {
    this.activities = activities;
    this.field.flock.setActivity(this.target.body.mind, activities);
  }

  /** Play a one-shot gesture on top of whatever the field is doing. */
  gesture(name: GestureName) {
    const t = this.now();
    this.gestures = [...liveGestures(this.gestures, t), { name, start: t, seed: Math.random() }];
  }

  setAmplitude(a: number) {
    this.ampTarget = Math.min(1, Math.max(0, a));
    this.lastAmpAt = this.now();
  }

  private now() {
    return (performance.now() - this.t0) / 1000;
  }

  private resize() {
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.shared.pixelRatio.value = pr;
    this.shared.scale.value = (h * pr) / (2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)));
    if (!this.running) this.renderOnce();
  }

  start() {
    if (this.running || document.hidden) return;
    this.running = true;
    this.lastFrame = 0;
    this.lastTick = performance.now();
    const loop = (ts: number) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      // adaptive frame rate: 30 fps idle/error, 60 fps when active
      const settled = this.springEnergy() < 1e-4;
      const minInterval = this.isActive || !settled || this.gestures.length > 0 ? 1000 / 61 : 1000 / 31;
      if (ts - this.lastFrame < minInterval) return;
      this.lastFrame = ts;
      this.tick();
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  private springEnergy() {
    let e = 0;
    for (let i = 0; i < DIM; i++) {
      const d = this.tgt[i] - this.cur[i];
      e += d * d + this.vel[i] * this.vel[i] * 0.01;
    }
    return e;
  }

  private tick() {
    const nowMs = performance.now();
    const dt = Math.min(0.05, (nowMs - this.lastTick) / 1000);
    this.lastTick = nowMs;
    const t = this.now();
    this.shared.time.value = t;

    // critically damped spring toward target vector
    const w = this.omega, w2 = w * w;
    for (let i = 0; i < DIM; i++) {
      const a = w2 * (this.tgt[i] - this.cur[i]) - 2 * w * this.vel[i];
      this.vel[i] += a * dt;
      this.cur[i] += this.vel[i] * dt;
    }
    unpack(this.cur, this.live);

    // amplitude: use streamed value if fresh, otherwise synthesize speech cadence
    let ampIn = this.ampTarget;
    const stale = t - this.lastAmpAt > 0.4;
    if (stale) {
      this.ampTarget *= Math.exp(-dt * 6);
      ampIn = this.ampTarget;
      if (this.target.state === "speaking") {
        const syll = Math.abs(Math.sin(t * 8.7) * Math.sin(t * 2.3 + 1.7));
        const phrase = 0.5 + 0.5 * Math.sin(t * 0.9);
        ampIn = Math.max(ampIn, syll * (0.35 + 0.65 * phrase));
      } else if (this.target.state === "listening") {
        ampIn = Math.max(ampIn, 0.15 + 0.15 * Math.abs(Math.sin(t * 3.1)));
      }
    }
    const k = ampIn > this.ampSmoothed ? 1 - Math.exp(-dt * 30) : 1 - Math.exp(-dt * 8);
    this.ampSmoothed += (ampIn - this.ampSmoothed) * k;

    // error: brief damped jitter after entry
    const since = t - this.stateEnteredAt;
    const jitter = this.target.state === "error" ? Math.exp(-since * 2.5) * Math.abs(Math.sin(since * 22)) : 0;

    this.gestures = liveGestures(this.gestures, t);
    const g = gestureFrame(this.gestures, t);
    this.field.update({ p: this.live, time: t, amplitude: this.ampSmoothed, jitter: Math.max(jitter, g.flinch.amp), gestures: g, effort: this.target.body }, dt);

    const hu = this.halo.material.uniforms;
    (hu.uColor.value as THREE.Color).setRGB(this.live.color[0], this.live.color[1], this.live.color[2]);
    hu.uStrength.value = this.live.haloStrength;
    hu.uRing.value = Math.max(this.live.ring * (0.6 + 0.4 * this.ampSmoothed), g.bloom.amp);
    hu.uStrength.value = this.live.haloStrength * (1 + 0.5 * g.bloom.amp + 0.3 * g.spark.amp);
    hu.uRadius.value = (this.live.radius * 1.02) / VIEW_HALF;

    this.renderer.render(this.scene, this.camera);

    if (this.onFrame) {
      this.fpsAcc += dt;
      this.fpsCount++;
      if (this.fpsAcc >= 1) {
        this.onFrame(this.fpsCount / this.fpsAcc);
        this.fpsAcc = 0;
        this.fpsCount = 0;
      }
    }
  }

  private renderOnce() {
    this.lastTick = performance.now();
    this.tick();
  }

  /** Jump straight to the target (no spring) — used for screenshots/tests. */
  settle() {
    this.cur.set(this.tgt);
    this.vel.fill(0);
    unpack(this.cur, this.live);
  }

  dispose() {
    this.stop();
    this.field.dispose();
    this.halo.geometry.dispose();
    this.halo.material.dispose();
    this.renderer.dispose();
  }
}
