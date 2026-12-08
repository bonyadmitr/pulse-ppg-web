// Diagnostic signal next to the grid features, never given to the core: the share of pixels brighter than a floating
// threshold. A pulse that barely moves the mean brightness can still move many pixels across the threshold, so a
// recording carries both signals of the same frames for comparison.

import { type FrameDesc, type PlaneLayout, rgbReader } from "./features";

export const BRIGHT_STEP_PX = 2;
export const BRIGHT_THR_START = 190;
export const BRIGHT_THR_MIN = 100;
export const BRIGHT_THR_MAX = 230;
const SHARE_HIGH = 0.6;
const SHARE_LOW = 0.4;

export interface BrightSample {
  /** Share of pixels with V = max(R, G, B) (0..255) above `thr`. */
  share: number;
  /** The threshold this frame was counted with. */
  thr: number;
  /** Mean V of the frame, 0..255. */
  meanV: number;
}

/** The threshold moves by 1 per frame towards a share of 0.4–0.6, so slow brightness drift does not reach the share. */
export class BrightShare {
  private thr = BRIGHT_THR_START;
  private readonly rgb = new Float64Array(3);

  push(buf: Uint8Array, layout: readonly PlaneLayout[], d: FrameDesc): BrightSample {
    const read = rgbReader(buf, layout, d);
    const { rgb, thr } = this;
    let above = 0;
    let sum = 0;
    let n = 0;
    for (let y = 0; y < d.height; y += BRIGHT_STEP_PX) {
      for (let x = 0; x < d.width; x += BRIGHT_STEP_PX) {
        read(x, y, rgb);
        const v = Math.max(rgb[0], rgb[1], rgb[2]) * 255;
        if (v > thr) above++;
        sum += v;
        n++;
      }
    }
    const share = above / n;
    if (share > SHARE_HIGH) this.thr = Math.min(BRIGHT_THR_MAX, thr + 1);
    else if (share < SHARE_LOW) this.thr = Math.max(BRIGHT_THR_MIN, thr - 1);
    return { share, thr, meanV: sum / n };
  }
}
