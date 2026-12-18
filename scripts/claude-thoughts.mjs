// Thought reader for AETHER v0.2. Tails the Claude Code transcript (JSONL) for
// new reasoning and reply text, and picks a few key terms from it to drift
// through the lattice. Nothing leaves the machine: the words go only to the
// local AETHER window.

import { closeSync, openSync, readSync, statSync } from "node:fs";

const MAX_READ = 512 * 1024; // never read more than this per tick
const WORDS_PER_THOUGHT = 3;

const STOP = new Set(
  `about above after again against all also although always among and another any are aren't around because been before
  being below between both but cannot could couldn't did didn't does doesn't doing done down during each either else
  enough even ever every few first for from further had hadn't has hasn't have haven't having here hers herself himself
  his how however into isn't its itself just know last least less let let's like likely made make makes many maybe might
  more most much must myself need needs never next not now off once one only onto other others our ours ourselves out over
  own perhaps probably quite rather really right said same say says see seem seems should shouldn't since some something
  still such sure take than that that's the their theirs them themselves then there there's these they they're thing
  things think this those though through thus too two under until upon use used uses using very want was wasn't way well
  were weren't what what's when where which while who whom whose why will with within without won't would wouldn't yes yet
  you your yours yourself going gonna okay fine good better best also check checking let's look looks looking want wants
  first second third last next instead actually already simply just really still need needed needs time times step steps
  work works working done doing via per etc then than both each either neither able unable new old now part parts point
  user users person reply message turn answer question note notes plan plans idea ideas option options kind sort case
  write writes writing read reads reading call calls calling file files run runs running test tests testing
  something anything everything nothing someone anyone everyone somewhere somehow anyway otherwise whether
  because though although unless rather quite pretty fairly mostly mainly basically probably possibly definitely
  instead also again around enough without within across along there here where today later earlier simple simpler
  thing stuff great nice cool fine okay right wrong true false real really maybe since given means mean meant`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Read transcript bytes appended since `offset`. Returns the new assistant
 * thinking/text and the new offset (only advanced past complete lines).
 */
export function readNewThoughts(path, offset) {
  let fd;
  try {
    const size = statSync(path).size;
    if (size < offset) offset = 0; // file was replaced
    if (size === offset) return { text: "", offset };
    const start = Math.max(offset, size - MAX_READ);
    const buf = Buffer.alloc(size - start);
    fd = openSync(path, "r");
    readSync(fd, buf, 0, buf.length, start);
    const chunk = buf.toString("utf8");
    const lastNl = chunk.lastIndexOf("\n");
    if (lastNl < 0) return { text: "", offset };
    const lines = chunk.slice(0, lastNl).split("\n");
    if (start > offset) lines.shift(); // first line may be partial after a skip
    const text = lines.map(thoughtText).filter(Boolean).join("\n");
    return { text, offset: start + Buffer.byteLength(chunk.slice(0, lastNl + 1)) };
  } catch {
    return { text: "", offset };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function thoughtText(line) {
  try {
    const o = JSON.parse(line);
    if (o.type !== "assistant" || !Array.isArray(o.message?.content)) return "";
    return o.message.content
      .map((c) => (c.type === "thinking" ? c.thinking : c.type === "text" ? c.text : ""))
      .filter((t) => typeof t === "string" && t.length > 0)
      .join("\n");
  } catch {
    return "";
  }
}

// identifiers, file names, Capitalized terms and ordinary words of 5+ letters
const TOKEN = /[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*/g;

function looksSecret(w) {
  if (/key|token|secret|pass|pwd|auth|cred|bearer/i.test(w)) return true;
  const digits = (w.match(/\d/g) || []).length;
  return digits >= 5 || (w.length >= 20 && /\d/.test(w) && /[a-z]/.test(w) && /[A-Z]/.test(w));
}

/** Pick the few most telling terms from a block of reasoning. Pure. */
export function keywords(text, recent = new Set(), n = WORDS_PER_THOUGHT) {
  const counts = new Map();
  const shape = new Map();
  for (const m of String(text).matchAll(TOKEN)) {
    const raw = m[0].replace(/[._-]+$/, "");
    const key = raw.toLowerCase();
    if (raw.length < 4 || raw.length > 32 || STOP.has(key) || looksSecret(raw)) continue;
    const isAcronym = /^[A-Z0-9]{3,}$/.test(raw);
    const isIdent = /[a-z][A-Z]|[._-]/.test(raw);
    if (!isAcronym && !isIdent && raw.length < 5) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (!shape.has(key) || isIdent) shape.set(key, raw); // keep the most code-like spelling
  }
  const score = (key) => {
    const w = shape.get(key);
    const ident = /[a-z][A-Z]|[._-]/.test(w) ? 1.6 : 0;
    const proper = /^[A-Z][a-z]/.test(w) ? 0.4 : 0;
    return counts.get(key) + ident + proper + Math.min(w.length, 12) / 12;
  };
  return [...counts.keys()]
    .filter((k) => !recent.has(k))
    .sort((a, b) => score(b) - score(a))
    .slice(0, n)
    .map((k) => shape.get(k));
}

// v0.3: which way a passage of reasoning is moving
const MIND_CUES = [
  ["deduce", /\b(or|either|whether|alternatively|instead|option|options|could|might|versus|vs|trade-?off|which one)\b|\?/gi],
  ["coalesce", /\b(so|therefore|thus|decide|decided|conclusion|plan|settled|final|in short|that means)\b/gi],
  ["probe", /\b(check|test|verify|confirm|try|see if|look at|inspect|measure|debug)\b/gi],
  ["grow", /\b(build|add|create|write|implement|extend|make|draft)\b/gi],
  ["weave", /\b(connect|combine|together|integrate|link|both|relate|merge)\b/gi],
  ["explore", /\b(wonder|explore|idea|imagine|what if|perhaps|curious|broad)\b/gi],
];

/** The mind's verb for a passage of reasoning: the cue family that dominates it, else "evolve". */
export function mindFrom(text) {
  let best = "evolve", score = 1;
  for (const [verb, re] of MIND_CUES) {
    const n = (String(text).match(re) || []).length;
    if (n > score) { best = verb; score = n; }
  }
  return best;
}

/** How deep the reasoning is getting, 0..1, from total thinking volume this turn. */
export function depthFrom(totalChars, elapsedMs) {
  // saturating curves: a long turn deepens gradually instead of pinning at 1 after a few minutes
  const fromThought = 0.5 * (1 - Math.exp(-totalChars / 6000));
  const fromTime = 0.3 * (1 - Math.exp(-elapsedMs / 600_000));
  return Math.round(Math.min(1, 0.2 + fromThought + fromTime) * 100) / 100;
}
