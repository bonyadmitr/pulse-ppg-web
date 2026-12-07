// The page's copy of the finger rule (arming, D23) must agree with the core's: same features on the same grids.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { initSync, PpgCore } from "../../vendor/ppg-core/ppg_wasm.js";
import { GRID_LEN, META_LEN } from "../core/codes";
import { contact, coveredWithoutTorch, fingerLike } from "./contact";
import { CELLS } from "./features";

initSync({ module: readFileSync(new URL("../../vendor/ppg-core/ppg_wasm_bg.wasm", import.meta.url)) });

function grid(cell: (c: number) => [number, number, number]): Float32Array {
  const g = new Float32Array(GRID_LEN).fill(0);
  for (let c = 0; c < CELLS; c++) g.set(cell(c), c * 3);
  return g;
}

function coreContact(g: Float32Array) {
  const core = new PpgCore();
  core.start("{}");
  const meta = new Float64Array(META_LEN).fill(Number.NaN);
  meta[7] = 1;
  core.push_frame(1, g, meta);
  const snap = JSON.parse(core.debug()) as { contact: Record<string, number>; finger_raw: boolean };
  core.free();
  return snap;
}

const GRIDS: [string, Float32Array][] = [
  ["finger", grid((c) => [0.7 + 0.01 * (c % 4), 0.12, 0.08])],
  ["room", grid((c) => [0.3 + 0.1 * (c % 4), 0.35, 0.3])],
  ["half finger", grid((c) => (c % 4 < 2 ? [0.7, 0.1, 0.08] : [0.1, 0.05, 0.05]))],
  ["dark finger", grid(() => [0.05, 0.01, 0.01])],
  ["bright", grid(() => [0.97, 0.5, 0.4])],
];

describe("contact features = the core's", () => {
  for (const [name, g] of GRIDS) {
    it(name, () => {
      const core = coreContact(g);
      const c = contact(g);
      expect(c.rg).toBeCloseTo(core.contact.rg, 9);
      expect(c.rb).toBeCloseTo(core.contact.rb, 9);
      expect(c.luma).toBeCloseTo(core.contact.luma, 9);
      expect(c.covCv).toBeCloseTo(core.contact.cov_cv, 9);
      expect(c.darkCells).toBeCloseTo(core.contact.dark_cells, 9);
      expect(fingerLike(c)).toBe(core.finger_raw);
    });
  }

  it("torch off: a covered lens is dark or uniformly red, an uncovered one sees the room", () => {
    expect(coveredWithoutTorch(contact(GRIDS[3][1]))).toBe(true);
    expect(coveredWithoutTorch(contact(GRIDS[0][1]))).toBe(true);
    expect(coveredWithoutTorch(contact(GRIDS[1][1]))).toBe(false);
  });
});
