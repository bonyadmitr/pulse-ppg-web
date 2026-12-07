// The pulse wave of the core (`wave_sample`, one per frame) over the last seconds, scaled to its own range.

const SECONDS = 6;
const FPS_GUESS = 60;

export class WaveView {
  private readonly samples: number[] = [];
  private frame = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {}

  clear(): void {
    this.samples.length = 0;
    this.schedule();
  }

  push(values: readonly number[]): void {
    this.samples.push(...values);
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
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const v of s) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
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
      const y = pad + (1 - (s[i] - lo) / span) * (h - 2 * pad);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}
