// The pulse wave of the core (`wave_sample`, one per frame) over the last seconds, scaled to its own range — the range
// of the last RANGE_S only, eased in (D41): a jolt of the settling finger must not squash the pulse for the whole 6 s
// on screen, and then make it «suddenly grow» when the jolt scrolls out.

const SECONDS = 6;
const FPS_GUESS = 60;
const RANGE_S = 2.5;
const EASE_S = 0.5;

/** [lo, hi] of the last RANGE_S of samples. */
export function recentRange(s: readonly number[]): [number, number] {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let i = Math.max(0, s.length - RANGE_S * FPS_GUESS); i < s.length; i++) {
    if (s[i] < lo) lo = s[i];
    if (s[i] > hi) hi = s[i];
  }
  return [lo, hi];
}

export class WaveView {
  private readonly samples: number[] = [];
  private frame = 0;
  private range: [number, number] | null = null;
  /** The core sends 0 until it has a wave: no flat line, no cliff where the wave starts (D41). */
  private started = false;
  private drawnAt = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {}

  clear(): void {
    this.samples.length = 0;
    this.range = null;
    this.started = false;
    this.schedule();
  }

  push(values: readonly number[]): void {
    let from = 0;
    if (!this.started) {
      from = values.findIndex((v) => v !== 0);
      if (from < 0) return;
      this.started = true;
    }
    this.samples.push(...values.slice(from));
    const max = SECONDS * FPS_GUESS;
    if (this.samples.length > max) this.samples.splice(0, this.samples.length - max);
    this.schedule();
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  private draw(): void {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(c.clientWidth * dpr));
    const h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    const s = this.samples;
    if (s.length < 2) return;
    const [tlo, thi] = recentRange(s);
    const now = performance.now();
    const k = this.range ? 1 - Math.exp(-(now - this.drawnAt) / 1000 / EASE_S) : 1;
    this.drawnAt = now;
    const [plo, phi] = this.range ?? [tlo, thi];
    // a wider wave takes its range at once (no clipped tops when the core finds the pulse); a narrower one eases in
    const lo = tlo < plo ? tlo : plo + (tlo - plo) * k;
    const hi = thi > phi ? thi : phi + (thi - phi) * k;
    this.range = [lo, hi];
    const span = hi - lo || 1;
    const pad = h * 0.12;
    const n = SECONDS * FPS_GUESS;
    const x0 = w - ((s.length - 1) / (n - 1)) * w;
    ctx.lineWidth = 2 * dpr;
    ctx.lineJoin = "round";
    ctx.strokeStyle = getComputedStyle(c).color;
    ctx.beginPath();
    for (let i = 0; i < s.length; i++) {
      const x = x0 + (i / (n - 1)) * w;
      const y = pad + (1 - Math.min(1.1, Math.max(-0.1, (s[i] - lo) / span))) * (h - 2 * pad);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}
