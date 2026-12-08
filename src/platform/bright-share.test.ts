import { describe, expect, it } from "vitest";
import { BRIGHT_THR_MAX, BRIGHT_THR_START, BrightShare } from "./bright-share";
import type { FrameDesc } from "./features";

const W = 8;
const H = 8;
const desc: FrameDesc = { format: "RGBA", width: W, height: H, matrix: null, fullRange: null };
const layout = [{ offset: 0, stride: W * 4 }];

/** Red frame: the left `brightCols` columns at `bright`, the rest at `dark` (0..255). */
function frame(brightCols: number, bright: number, dark: number): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) buf[(y * W + x) * 4] = x < brightCols ? bright : dark;
  return buf;
}

describe("BrightShare", () => {
  it("counts the pixels above the threshold and keeps the threshold inside 0.4–0.6", () => {
    const s = new BrightShare().push(frame(4, 200, 150), layout, desc);
    expect(s).toEqual({ share: 0.5, thr: BRIGHT_THR_START, meanV: 175 });
  });

  it("moves the threshold by 1 per frame towards the band and stops at its limit", () => {
    const probe = new BrightShare();
    const all = frame(W, 255, 255);
    expect(probe.push(all, layout, desc).thr).toBe(BRIGHT_THR_START);
    expect(probe.push(all, layout, desc).thr).toBe(BRIGHT_THR_START + 1);
    for (let i = 0; i < 100; i++) probe.push(all, layout, desc);
    expect(probe.push(all, layout, desc).thr).toBe(BRIGHT_THR_MAX);
  });

  it("follows a small brightness change the threshold sits on", () => {
    const probe = new BrightShare();
    // a ramp of brightness over the columns around the threshold: 1 level darker moves one column below it
    const ramp = (shift: number) => {
      const buf = new Uint8Array(W * H * 4);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) buf[(y * W + x) * 4] = 187 + x + shift;
      return buf;
    };
    const a = probe.push(ramp(0), layout, desc).share;
    const b = probe.push(ramp(-1), layout, desc).share;
    expect(a - b).toBeCloseTo(1 / 4, 10);
  });
});
