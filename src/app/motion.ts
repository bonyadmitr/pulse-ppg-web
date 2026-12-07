// Accelerometer on the page (design §4.3): iOS asks for permission only inside a tap handler, before any await —
// `request()` must be the first call of the "Start" handler. The filtered value goes to the worker on every sample.

import { AccelHighPass } from "../platform/motion";

type PermissionFn = () => Promise<"granted" | "denied">;

export class MotionSource {
  permission = "not asked";
  private readonly filter = new AccelHighPass();
  private listening = false;

  constructor(private readonly onValue: (g: number) => void) {}

  /** Call synchronously from a tap handler. */
  request(): void {
    const DME = (globalThis as { DeviceMotionEvent?: { requestPermission?: PermissionFn } }).DeviceMotionEvent;
    if (!DME) {
      this.permission = "no sensor";
      return;
    }
    if (typeof DME.requestPermission === "function") {
      if (this.permission === "granted") return;
      DME.requestPermission()
        .then((r) => {
          this.permission = r;
          if (r === "granted") this.listen();
        })
        .catch((e) => {
          this.permission = `error: ${(e as Error).name}`;
        });
    } else {
      this.permission = "not required";
      this.listen();
    }
  }

  /** A new session starts from a clean filter (design §4.4). */
  reset(): void {
    this.filter.reset();
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    window.addEventListener("devicemotion", (e) => {
      const a = e.acceleration;
      if (!a || a.x === null || a.y === null || a.z === null) return;
      const g = this.filter.push(a.x, a.y, a.z, e.timeStamp / 1000);
      if (Number.isFinite(g)) this.onValue(g);
    });
  }
}
