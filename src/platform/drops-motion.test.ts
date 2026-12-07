import { describe, expect, it } from "vitest";
import { DropCounter } from "./drops";
import { AccelHighPass, STANDARD_GRAVITY } from "./motion";

describe("DropCounter", () => {
  const P = 1 / 60;

  it("counts frames missing between timestamps by the median period", () => {
    const d = new DropCounter();
    let t = 1000;
    const advance = (periods: number) => {
      t += periods * P;
      return d.push(t);
    };
    const got = Array.from({ length: 30 }, () => advance(1));
    expect(got.every((n) => n === 0)).toBe(true);
    expect(advance(3)).toBe(2);
    expect(advance(1)).toBe(0);
    expect(advance(1.4)).toBe(0);
    expect(advance(1.6)).toBe(1);
  });

  it("first frame and non-increasing timestamps count nothing", () => {
    const d = new DropCounter();
    expect(d.push(5)).toBe(0);
    expect(d.push(5)).toBe(0);
    expect(d.push(4.9)).toBe(0);
  });

  it("follows a camera that switches to 30 fps", () => {
    const d = new DropCounter();
    let t = 0;
    const advance = (periods: number) => {
      t += periods * P;
      return d.push(t);
    };
    for (let i = 0; i < 60; i++) advance(1);
    const slow = Array.from({ length: 90 }, () => advance(2));
    expect(slow.slice(-30).every((n) => n === 0)).toBe(true);
  });
});

describe("AccelHighPass", () => {
  const dt = 1 / 60;

  it("is in g, not m/s²: a 2 Hz shake of 0.1 m/s² reads about 0.01 g", () => {
    const f = new AccelHighPass();
    let peak = 0;
    for (let i = 0; i < 600; i++) {
      const t = i * dt;
      const g = f.push(0.1 * Math.sin(2 * Math.PI * 2 * t), 0, 0, t);
      if (i > 300) peak = Math.max(peak, g);
    }
    expect(peak).toBeGreaterThan(0.009);
    expect(peak).toBeLessThan(0.0105);
  });

  it("removes a constant offset (sensor bias) within seconds", () => {
    const f = new AccelHighPass();
    let g = Number.NaN;
    for (let i = 0; i < 600; i++) g = f.push(0.3, -0.2, STANDARD_GRAVITY * 0.05, i * dt);
    expect(g).toBeLessThan(1e-4);
  });

  it("starts with NaN, restarts after a pause and after reset", () => {
    const f = new AccelHighPass();
    expect(f.push(1, 0, 0, 0)).toBeNaN();
    expect(f.push(2, 0, 0, dt)).toBeGreaterThan(0);
    expect(f.push(2, 0, 0, 5)).toBeNaN();
    f.reset();
    expect(f.value).toBeNaN();
  });
});
