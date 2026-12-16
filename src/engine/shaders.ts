// All fragment shaders output PREMULTIPLIED color (rgb * a, a). Materials pair this with
// (ONE, ONE) for color and (ONE, ONE_MINUS_SRC_ALPHA) for alpha, which gives additive
// "light" while keeping the canvas alpha sane for the OS compositor on a transparent window.

export const nodeVertex = /* glsl */ `
  attribute float aAlpha;
  attribute float aSize;
  attribute float aFocal;
  uniform float uPixelRatio;
  uniform float uScale;      // viewport height in px / 2
  uniform float uCamDist;
  varying float vAlpha;
  varying float vFocal;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    // perspective size attenuation, clamped so the mini-orb stays crisp
    float s = aSize * uScale / -mv.z;
    gl_PointSize = clamp(s, 1.0, 28.0 * uPixelRatio);
    // depth cue: back-facing nodes are dimmer
    float depth = mix(1.0, 0.35, smoothstep(uCamDist - 0.8, uCamDist + 1.2, -mv.z));
    vAlpha = aAlpha * depth;
    vFocal = aFocal;
  }
`;

export const nodeFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uAccent;
  uniform float uOpacity;
  varying float vAlpha;
  varying float vFocal;
  void main() {
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    float r2 = dot(p, p);
    if (r2 > 1.0) discard;
    float core = exp(-r2 * 9.0);
    float glow = exp(-r2 * 3.0) * 0.45;
    float a = (core + glow) * vAlpha * uOpacity;
    vec3 c = mix(uColor, uAccent, clamp(vFocal + core * 0.35, 0.0, 1.0));
    gl_FragColor = vec4(c * a, a);
  }
`;

export const edgeVertex = /* glsl */ `
  attribute float aAlpha;
  attribute float aT;      // 0 at one end of the filament, 1 at the other
  attribute float aPhase;  // per-edge pulse offset
  varying float vAlpha;
  varying float vT;
  varying float vPhase;
  void main() {
    vAlpha = aAlpha;
    vT = aT;
    vPhase = aPhase;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const edgeFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uAccent;
  uniform float uOpacity;
  uniform float uTime;
  uniform float uPulse;
  uniform float uPulseSpeed;
  varying float vAlpha;
  varying float vT;
  varying float vPhase;
  void main() {
    // traveling light packet: a narrow gaussian that moves along the edge
    float head = fract(uTime * uPulseSpeed * 0.5 + vPhase);
    float d = vT - head;
    float packet = exp(-d * d * 220.0) * uPulse * step(0.55, fract(vPhase * 7.31));
    float a = vAlpha * uOpacity + packet * vAlpha * 2.2;
    vec3 c = mix(uColor, uAccent, clamp(packet * 1.5, 0.0, 1.0));
    gl_FragColor = vec4(c * a, a);
  }
`;

export const haloVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv * 2.0 - 1.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// The halo has two jobs: a faint dark backing disc so the lattice reads on white
// wallpapers, and a soft colored aura (+ optional ring pulse) for dark ones.
export const haloFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  uniform float uRing;
  uniform float uTime;
  uniform float uRadius;   // lattice radius in halo-uv units
  varying vec2 vUv;
  void main() {
    float r = length(vUv);
    if (r > 1.0) discard;
    float edgeFade = 1.0 - smoothstep(0.82, 1.0, r);

    // dark backing disc (alpha only, contributes no light)
    float back = smoothstep(uRadius * 1.25, uRadius * 0.2, r) * 0.32 * uStrength;

    // colored aura
    float aura = exp(-pow(r / (uRadius * 1.05), 2.0) * 2.2) * 0.22 * uStrength;

    // listening ring: expands from lattice edge outward, fading as it goes
    float ph = fract(uTime * 0.7);
    float ringR = uRadius * (1.08 + ph * 0.5);
    float ring = exp(-pow((r - ringR) * 38.0, 2.0)) * (1.0 - ph) * uRing * 0.55;

    float light = (aura + ring) * edgeFade;
    float a = clamp(back * edgeFade + light, 0.0, 1.0);
    gl_FragColor = vec4(uColor * light, a);
  }
`;
