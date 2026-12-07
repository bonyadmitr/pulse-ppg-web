// Frames dropped between two delivered frames (design §4.3): MediaStreamTrackProcessor keeps a one-frame buffer and
// silently discards older frames, so the count comes from the timestamps: max(0, round(dt / median period) − 1).

export const PERIOD_WINDOW = 60;

export class DropCounter {
  private last: number | null = null;
  private readonly dts: number[] = [];

  /** Frames dropped before the frame at `tS` (seconds on the frame clock). */
  push(tS: number): number {
    const prev = this.last;
    this.last = tS;
    if (prev === null) return 0;
    const dt = tS - prev;
    if (!(dt > 0)) return 0;
    this.dts.push(dt);
    if (this.dts.length > PERIOD_WINDOW) this.dts.shift();
    const sorted = [...this.dts].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    return Math.max(0, Math.round(dt / median) - 1);
  }
}
