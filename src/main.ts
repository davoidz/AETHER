import { SceneManager } from "./engine/SceneManager";
import { GESTURES, isGesture, parseBody } from "./engine/body";
import type { Activity } from "./engine/motion/Flock";
import { isVerb, VERBS } from "./engine/motion/verbs";
import { ThoughtWords } from "./engine/ThoughtWords";
import { isPresenceState, STATES, type StatePayload, type ThemeName } from "./types";

const MIN_SIZE = 160;
const MAX_SIZE = 800;

const canvas = document.getElementById("stage") as HTMLCanvasElement;
const labelEl = document.getElementById("label") as HTMLDivElement;
const devEl = document.getElementById("dev") as HTMLDivElement;

const engine = new SceneManager(canvas);
const thoughts = new ThoughtWords(document.getElementById("thoughts") as HTMLDivElement);
const inTauri = "__TAURI_INTERNALS__" in window;

// ---------------------------------------------------------------- state intake

let currentLabel = "";
let hovering = false;
let labelTimer = 0;

function showLabel() {
  window.clearTimeout(labelTimer);
  if (!currentLabel || !hovering) {
    labelEl.classList.remove("show");
    return;
  }
  labelEl.textContent = currentLabel;
  labelEl.classList.add("show");
  labelTimer = window.setTimeout(() => labelEl.classList.remove("show"), 2000);
}

function applyPayload(p: StatePayload) {
  // v0.2: body / gesture / words may arrive with or without a state change
  if (p.body && typeof p.body === "object") engine.setTarget({ body: parseBody(p.body, engine.body) });
  if (isGesture(p.gesture)) engine.gesture(p.gesture);
  if (Array.isArray(p.voices)) engine.setActivities(parseVoices(p.voices));
  if (Array.isArray(p.words)) thoughts.show(p.words.filter((w): w is string => typeof w === "string"));
  if (!isPresenceState(p.state)) return;
  const theme: ThemeName | undefined = p.theme === "monochrome" ? "monochrome" : p.theme ? "default" : undefined;
  engine.setTarget({
    state: p.state,
    ...(typeof p.intensity === "number" ? { intensity: p.intensity } : {}),
    ...(theme ? { theme } : {}),
  });
  if (typeof p.amplitude === "number") engine.setAmplitude(p.amplitude);
  if (typeof p.label === "string" && p.label !== currentLabel) {
    currentLabel = p.label;
    if (hovering) showLabel();
  }
}

function parseVoices(raw: unknown[]): Activity[] {
  return raw
    .filter((v): v is Record<string, unknown> => !!v && typeof v === "object")
    .filter((v) => isVerb(v.verb))
    .slice(0, 3)
    .map((v, i) => ({
      id: typeof v.id === "string" ? v.id.slice(0, 40) : `v${i}`,
      verb: v.verb as Activity["verb"],
      ...(typeof v.weight === "number" && Number.isFinite(v.weight) ? { weight: v.weight } : {}),
      delegated: v.delegated === true,
    }));
}

canvas.addEventListener("pointerenter", () => {
  hovering = true;
  showLabel();
});
canvas.addEventListener("pointerleave", () => {
  hovering = false;
  labelEl.classList.remove("show");
});

// ---------------------------------------------------------------- desktop shell

async function initTauri() {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();

  await listen<StatePayload>("aether://state", (e) => applyPayload(e.payload));
  applyPayload(await invoke<StatePayload>("get_state"));

  // Drag: only start an OS drag after a few px of movement, so clicks and
  // double-clicks still reach us (data-tauri-drag-region would eat dblclick).
  let down: { x: number; y: number } | null = null;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button === 0) down = { x: e.screenX, y: e.screenY };
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!down || (e.buttons & 1) === 0) return (down = null), undefined;
    if (Math.hypot(e.screenX - down.x, e.screenY - down.y) > 3) {
      down = null;
      win.startDragging().catch(() => {});
    }
  });
  window.addEventListener("pointerup", () => (down = null));

  canvas.addEventListener("dblclick", (e) => {
    e.preventDefault();
    invoke("toggle_pin").catch(() => {});
  });
  window.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    invoke("show_context_menu").catch(() => {});
  });

  // Scroll-to-scale with a short ease; Rust keeps the window center anchored.
  let size = await invoke<number>("get_window_size");
  let targetSize = size;
  let animating = false;
  const step = () => {
    const diff = targetSize - size;
    if (Math.abs(diff) < 0.5) {
      size = targetSize;
      animating = false;
      invoke("set_window_size", { size: Math.round(size) }).catch(() => {});
      return;
    }
    size += diff * 0.35;
    invoke("set_window_size", { size: Math.round(size) }).catch(() => {});
    requestAnimationFrame(step);
  };
  window.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      targetSize = Math.min(MAX_SIZE, Math.max(MIN_SIZE, targetSize * Math.exp(-dy * 0.0015)));
      if (!animating) {
        animating = true;
        requestAnimationFrame(step);
      }
    },
    { passive: false },
  );
  await listen<number>("aether://size", (e) => {
    size = targetSize = e.payload;
  });
}

// ---------------------------------------------------------------- browser preview (vite dev / tests)

function initBrowserPreview() {
  const q = new URLSearchParams(location.search);
  const s = q.get("state");
  applyPayload({
    state: isPresenceState(s) ? s : "idle",
    intensity: q.has("intensity") ? Number(q.get("intensity")) : undefined,
    amplitude: q.has("amplitude") ? Number(q.get("amplitude")) : undefined,
    theme: q.get("theme") ?? undefined,
    label: q.get("label") ?? undefined,
  });
  if (q.has("settle")) engine.settle();
  if (q.has("dev")) {
    devEl.hidden = false;
    engine.onFrame = (fps) => (devEl.textContent = `${engine.state} · ${fps.toFixed(0)} fps · keys 1–6`);
  }
  document.body.style.background = q.get("bg") ?? "";
  // keys 1-6: states. q w e r t y u i: gestures. a s d f g h j k l ; z x: mind verbs.
  // v: add a side voice doing a random verb, c: clear voices. Body via ?body={"focus":0.9,...}
  const gestureKeys = "qwertyui";
  const verbKeys = "asdfghjkl;zx";
  let side: Activity[] = [];
  window.addEventListener("keydown", (e) => {
    const i = Number(e.key) - 1;
    if (i >= 0 && i < STATES.length) applyPayload({ state: STATES[i], label: STATES[i] });
    const g = gestureKeys.indexOf(e.key);
    if (g >= 0) applyPayload({ gesture: GESTURES[g], words: [GESTURES[g]] });
    const m = verbKeys.indexOf(e.key);
    if (m >= 0) applyPayload({ body: { mind: VERBS[m] }, words: [VERBS[m]] });
    if (e.key === "v" || e.key === "c") {
      const verb = VERBS[2 + Math.floor(Math.random() * 9)];
      side = e.key === "c" ? [] : [...side, { id: `k${Date.now()}`, verb }].slice(-3);
      applyPayload({ voices: side, words: e.key === "v" ? [`+${verb}`] : [] });
    }
  });
  const body = q.get("body");
  if (body) {
    try {
      applyPayload({ body: JSON.parse(body) });
    } catch {
      console.warn("[aether] ?body= is not valid JSON");
    }
  }
  // Expose for scripted tests: window.aether.apply({state:"thinking"})
  (window as unknown as { aether: unknown }).aether = { apply: applyPayload, settle: () => engine.settle() };
}

engine.start();
if (inTauri) initTauri().catch((err) => console.error("[aether] init failed", err));
else initBrowserPreview();
