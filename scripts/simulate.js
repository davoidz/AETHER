#!/usr/bin/env node
// Cycles AETHER through all six states over the WebSocket API, streaming
// intensity/amplitude curves at 30 Hz. Node 22+ (global WebSocket).
//
//   node scripts/simulate.js                 # one full cycle
//   node scripts/simulate.js --loop          # repeat forever
//   node scripts/simulate.js --only speaking # hold one state
//   node scripts/simulate.js --seconds 4 --theme monochrome --port 9420

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};
const PORT = Number(opt("port", 9420));
const SECONDS = Number(opt("seconds", 6));
const ONLY = opt("only", null);
const THEME = opt("theme", "default");
const LOOP = args.includes("--loop");
const HZ = 30;

const clamp = (v) => Math.max(0, Math.min(1, v));
const noise = (t, s = 0) => 0.5 + 0.25 * Math.sin(t * 2.1 + s) + 0.15 * Math.sin(t * 5.3 + s * 2) + 0.1 * Math.sin(t * 11.7 + s * 3);

// Each scene: label + function of (t seconds into scene, u = 0..1 progress) -> payload extras
const SCENES = {
  idle: { label: "Standing by", f: () => ({ intensity: 0.3 }) },
  listening: {
    label: "Listening…",
    // mic-like RMS: bursts of speech with silences
    f: (t) => ({ intensity: 0.6, amplitude: clamp((Math.sin(t * 1.7) > -0.2 ? 1 : 0.1) * noise(t * 3, 1) * 0.9) }),
  },
  thinking: {
    label: "Synthesizing architecture…",
    // complexity ramps up through the scene
    f: (t, u) => ({ intensity: clamp(0.35 + 0.65 * u + 0.08 * Math.sin(t * 4)) }),
  },
  executing: {
    label: "Running tool: cargo build",
    f: (t) => ({ intensity: clamp(0.7 + 0.2 * Math.sin(t * 2 * Math.PI * 0.5)) }),
  },
  speaking: {
    label: "Speaking",
    // TTS-ish cadence: syllables inside phrases, short pauses between phrases
    f: (t) => {
      const phrase = Math.sin(t * 0.9) > -0.6 ? 1 : 0;
      const syll = Math.abs(Math.sin(t * 9.3)) * (0.6 + 0.4 * Math.sin(t * 2.7));
      return { intensity: 0.7, amplitude: clamp(phrase * syll) };
    },
  },
  error: { label: "Tool call failed (exit 1)", f: () => ({ intensity: 0.6 }) },
};
const ORDER = ONLY ? [ONLY] : ["idle", "listening", "thinking", "executing", "speaking", "error", "idle"];
if (ONLY && !SCENES[ONLY]) {
  console.error(`unknown state "${ONLY}". one of: ${Object.keys(SCENES).join(", ")}`);
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error(`cannot reach ws://127.0.0.1:${PORT}/ws — is AETHER running?`));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.error) console.error("server:", m.error);
    };
  });
}

async function run() {
  const ws = await connect();
  console.log(`connected to ws://127.0.0.1:${PORT}/ws`);
  do {
    for (const state of ORDER) {
      const scene = SCENES[state];
      const dur = ONLY ? Infinity : state === "idle" ? Math.min(3, SECONDS) : SECONDS;
      process.stdout.write(`→ ${state.padEnd(10)} ${scene.label}\n`);
      const start = Date.now();
      let first = true;
      for (;;) {
        const t = (Date.now() - start) / 1000;
        if (t >= dur) break;
        const payload = { state, theme: THEME, ...scene.f(t, t / (Number.isFinite(dur) ? dur : 10)) };
        if (first) payload.label = scene.label;
        first = false;
        ws.send(JSON.stringify(payload));
        await sleep(1000 / HZ);
      }
    }
  } while (LOOP);
  ws.send(JSON.stringify({ state: "idle", intensity: 0.5, label: "" }));
  await sleep(100);
  ws.close();
}

run().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
