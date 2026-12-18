/**
 * Thought words (v0.2): key terms from Claude's reasoning drift through the
 * lattice and fade, so you can see what it is thinking about. DOM text over the
 * canvas keeps the glyphs crisp at any window size.
 */

const MAX_ON_SCREEN = 6;
const STAGGER_MS = 260;
const WORD_MAX = 32;

export class ThoughtWords {
  private live = 0;

  constructor(private readonly host: HTMLDivElement) {}

  show(words: readonly string[]) {
    words
      .map((w) => w.trim().slice(0, WORD_MAX))
      .filter((w) => w.length > 0)
      .slice(0, MAX_ON_SCREEN)
      .forEach((w, i) => window.setTimeout(() => this.spawn(w), i * STAGGER_MS));
  }

  private spawn(word: string) {
    if (this.live >= MAX_ON_SCREEN) return;
    const el = document.createElement("span");
    el.className = "thought";
    el.textContent = word; // textContent: never parsed as HTML
    // place on a ring inside the orb, drifting gently outward
    const a = Math.random() * Math.PI * 2;
    const r = 0.12 + Math.random() * 0.2;
    el.style.left = `${50 + Math.cos(a) * r * 100}%`;
    el.style.top = `${50 + Math.sin(a) * r * 100}%`;
    el.style.setProperty("--dx", `${Math.cos(a) * 14}px`);
    el.style.setProperty("--dy", `${Math.sin(a) * 14 - 6}px`);
    el.style.setProperty("--dur", `${3.6 + Math.random() * 1.4}s`);
    el.style.setProperty("--peak", `${0.85 + Math.random() * 0.15}`);
    this.live += 1;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.remove();
      this.live -= 1;
    };
    el.addEventListener("animationend", finish);
    // animations pause while the window is hidden: don't let the counter stick
    window.setTimeout(finish, 6000);
    this.host.appendChild(el);
  }
}
