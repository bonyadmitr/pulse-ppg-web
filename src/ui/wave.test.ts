// The wave's scale (D41): the range of the last seconds only, so an early jolt does not squash the pulse for long.

import { describe, expect, it } from "vitest";
import { recentRange } from "./wave";

describe("wave scale", () => {
  it("forgets a jolt once it is 2.5 s old", () => {
    const pulse = (i: number) => 0.01 * Math.sin((2 * Math.PI * i) / 60);
    const s = Array.from({ length: 360 }, (_, i) => (i >= 30 && i < 60 ? 0.05 : pulse(i)));
    const [lo, hi] = recentRange(s);
    expect(hi - lo).toBeLessThan(0.021);
    expect(hi - lo).toBeGreaterThan(0.019);
    const [jlo, jhi] = recentRange(s.slice(0, 120));
    expect(jhi - jlo).toBeGreaterThan(0.05);
  });
});
