// The measurement ring (D33): starts with the measurement, never jumps or goes back, closes with the core.

import { describe, expect, it } from "vitest";
import { CREEP_SHARE, MAX_RATE, RING_START, type Ring, stepRing } from "./ring";

/** Ticks every 0.1 s; `real(t)` is the core's clean share at t. */
function run(until: number, real: (t: number) => number): Ring[] {
  const out: Ring[] = [];
  let r = RING_START;
  for (let i = 1; i * 0.1 <= until + 1e-9; i++) {
    const t = i * 0.1;
    r = stepRing(r, t, real(t));
    out.push(r);
  }
  return out;
}

/** The core's clean share: nothing until `first`, then `jump` at once, then 1/18 per second. */
const credited = (first: number, jump: number) => (t: number) => (t < first ? 0 : Math.min(1, jump + (t - first) / 18));

/** No step back, no step above the rate (the last one, to 100 % with the core's result, aside). */
function expectSmooth(rs: Ring[]): void {
  for (let i = 1; i < rs.length; i++) {
    const step = rs[i].shown - rs[i - 1].shown;
    expect(step).toBeGreaterThanOrEqual(0);
    if (rs[i].shown < 1) expect(step).toBeLessThanOrEqual(MAX_RATE * 0.1 + 1e-12);
  }
}

describe("the measurement ring", () => {
  it("starts with the measurement and stays below its creep while the core has credited nothing", () => {
    const rs = run(30, () => 0);
    expect(rs[9].shown).toBeGreaterThan(0.03);
    expect(rs.at(-1)?.shown).toBeLessThan(CREEP_SHARE);
    expectSmooth(rs);
  });

  it("a late, big credit (17 s, 54 %): no jump, then it follows the clean share and closes with the core", () => {
    const real = credited(17, 9.7 / 18);
    const rs = run(17 + (18 - 9.7), real);
    expectSmooth(rs);
    expect(rs.at(-1)?.shown).toBe(1);
    expect(rs.at(-2)?.shown).toBeGreaterThan(0.97);
  });

  it("a credit smaller than the ring: the ring waits, then spreads its rest over the missing clean time", () => {
    const rs = run(20 + 16, credited(20, 2 / 18));
    expectSmooth(rs);
    const a = rs[199].anchor;
    expect(a.at).toBeGreaterThan(2 / 18);
    const half = rs[199 + 80]; // 8 s later: half of the 16 s still missing
    expect(half.shown).toBeCloseTo(a.at + (1 - a.at) / 2, 1);
    expect(rs.at(-1)?.shown).toBe(1);
  });

  it("a finger slip mid-way (the next segment credits later at once): the ring creeps on, no jump", () => {
    const real = (t: number) =>
      t < 8 ? 0 : t < 14 ? 0.3 + (t - 8) / 18 : t < 21 ? 0.3 + 6 / 18 : Math.min(1, 0.3 + 12 / 18 + (t - 21) / 18);
    const rs = run(21.5, real);
    expectSmooth(rs);
    expect(rs[208].shown - rs[140].shown).toBeGreaterThan(0.03);
    expect(rs.at(-1)?.shown).toBeLessThan(1);
  });

  it("never goes back when the clean share falls or the updates pause", () => {
    const rs = run(20, (t) => (t < 8 ? 0 : t < 12 ? 0.3 : 0.1));
    expectSmooth(rs);
    const paused = stepRing(rs[99], 10 + 5, 0.9);
    expect(paused.shown - rs[99].shown).toBeLessThanOrEqual(MAX_RATE * 0.5 + 1e-12);
  });
});
