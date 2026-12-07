// Motion for the core (design §4.3): `DeviceMotionEvent.acceleration` (without gravity, m/s²) → first-order high-pass
// at 0.5 Hz per axis → magnitude / g0 = accel_hp_g in g. Mixing up m/s² and g makes every frame "motion".

export const STANDARD_GRAVITY = 9.80665;
export const HIGH_PASS_HZ = 0.5;
const RC = 1 / (2 * Math.PI * HIGH_PASS_HZ);
/** Gaps longer than this restart the filter (sensor paused). */
const MAX_GAP_S = 1;

export class AccelHighPass {
  private lastT: number | null = null;
  private prev: [number, number, number] = [0, 0, 0];
  private out: [number, number, number] = [0, 0, 0];
  /** Latest magnitude in g; NaN until two samples arrived. */
  value = Number.NaN;

  reset(): void {
    this.lastT = null;
    this.out = [0, 0, 0];
    this.value = Number.NaN;
  }

  /** One sample: acceleration in m/s² at `tS` seconds. Returns the new magnitude in g (NaN for the first). */
  push(x: number, y: number, z: number, tS: number): number {
    const v: [number, number, number] = [x, y, z];
    if (!v.every(Number.isFinite)) return this.value;
    const dt = this.lastT === null ? Number.NaN : tS - this.lastT;
    if (!(dt > 0) || dt > MAX_GAP_S) {
      this.out = [0, 0, 0];
      this.value = Number.NaN;
    } else {
      const alpha = RC / (RC + dt);
      for (let i = 0; i < 3; i++) this.out[i] = alpha * (this.out[i] + v[i] - this.prev[i]);
      this.value = Math.hypot(...this.out) / STANDARD_GRAVITY;
    }
    this.lastT = tS;
    this.prev = v;
    return this.value;
  }
}
