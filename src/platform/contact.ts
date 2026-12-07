// Contact features of one frame for the automatic start (D23): a platform-side copy of the core's finger colour and
// cover rule (spec §4.2 stage 1). The web only decides when to start a core session; the core decides the finger.

import { CELLS } from "./features";

/** Spec §4.2 stage 1 thresholds (core `params.rs`: CONTACT_*). */
const RG_MIN = 1.6;
const RB_MIN = 1.6;
const L_MIN = 0.1;
const L_MAX = 0.95;
const COV_CV_MAX = 0.35;
const DARK_CELL_R = 0.15;
const DARK_CELLS_MAX = 0.25;
const RATIO_EPS = 1 / 255;
/** Torch off: below this brightness the lens counts as covered. */
const COVERED_DARK_L = 0.08;

export interface Contact {
  rg: number;
  rb: number;
  luma: number;
  covCv: number;
  darkCells: number;
}

/** `grid`: GridArray layout (cell_rgb 16×3 first). Same formulas as the core's `contact_features`. */
export function contact(grid: ArrayLike<number>): Contact {
  const mean = [0, 0, 0];
  for (let c = 0; c < CELLS; c++) for (let ch = 0; ch < 3; ch++) mean[ch] += grid[c * 3 + ch];
  for (let ch = 0; ch < 3; ch++) mean[ch] /= CELLS;
  let sq = 0;
  let dark = 0;
  for (let c = 0; c < CELLS; c++) {
    const r = grid[c * 3];
    sq += (r - mean[0]) ** 2;
    if (r < DARK_CELL_R) dark++;
  }
  const r = mean[0];
  return {
    rg: r / Math.max(mean[1], RATIO_EPS),
    rb: r / Math.max(mean[2], RATIO_EPS),
    luma: 0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2],
    covCv: r > 0 ? Math.sqrt(sq / CELLS) / r : Number.POSITIVE_INFINITY,
    darkCells: dark / CELLS,
  };
}

/** A finger in torch light by the core's rule (before its 0.3 s debounce). */
export function fingerLike(c: Contact): boolean {
  return (
    c.rg > RG_MIN &&
    c.rb > RB_MIN &&
    L_MIN < c.luma &&
    c.luma < L_MAX &&
    c.covCv < COV_CV_MAX &&
    c.darkCells < DARK_CELLS_MAX
  );
}

/** Torch off: the lens looks covered — dark, or uniform and red (room light through the finger). An uncovered lens
 *  in a lit room sees the room; in a dark room it looks covered too, so the start then needs the button. */
export function coveredWithoutTorch(c: Contact): boolean {
  return c.luma < COVERED_DARK_L || (c.covCv < COV_CV_MAX && c.rg > RG_MIN);
}
