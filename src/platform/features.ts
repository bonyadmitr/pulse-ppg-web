// Frame features (design §4.3, spec §3): a 4x4 grid over the frame read every 4th pixel in both directions — mean
// R, G, B per cell (0..1, encoded values) and the shares of pixels with R >= 250/255 and G >= 250/255.

import { GRID_LEN } from "../core/codes";

export const GRID_SIDE = 4;
export const CELLS = GRID_SIDE * GRID_SIDE;
export const STEP_PX = 4;
const CLIP = 250 / 255;

export interface PlaneLayout {
  offset: number;
  stride: number;
}

/** What a VideoFrame says about its pixels; `matrix`/`fullRange` from `VideoFrame.colorSpace` (null = not given). */
export interface FrameDesc {
  format: string;
  width: number;
  height: number;
  matrix: string | null;
  fullRange: boolean | null;
}

export interface YuvConversion {
  /** R = Y + kr·Cr; G = Y − kgb·Cb − kgr·Cr; B = Y + kb·Cb. */
  kr: number;
  kgb: number;
  kgr: number;
  kb: number;
  fullRange: boolean;
  matrix: "bt709" | "bt601";
  /** Matrix or range were not given by the frame: BT.709 / video range assumed (written into the recording). */
  assumed: boolean;
}

const BT709 = { kr: 1.5748, kgb: 0.187324, kgr: 0.468124, kb: 1.8556 };
const BT601 = { kr: 1.402, kgb: 0.344136, kgr: 0.714136, kb: 1.772 };

export function yuvConversion(matrix: string | null, fullRange: boolean | null): YuvConversion {
  const is601 = matrix === "bt470bg" || matrix === "smpte170m";
  const known = is601 || matrix === "bt709";
  return {
    ...(is601 ? BT601 : BT709),
    fullRange: fullRange === true,
    matrix: is601 ? "bt601" : "bt709",
    assumed: !known || fullRange === null,
  };
}

export const SUPPORTED_FORMATS = ["NV12", "I420", "RGBA", "RGBX", "BGRA", "BGRX"] as const;

export function isSupportedFormat(format: string): boolean {
  return (SUPPORTED_FORMATS as readonly string[]).includes(format);
}

/** Decimal rounding of the features: the recording stores and the core receives exactly these values. */
export const roundFeature = (v: number): number => Math.round(v * 1e6) / 1e6;

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/**
 * Reader of one pixel of a frame copied with `VideoFrame.copyTo` (`layout` = its result): R, G, B (0..1, encoded
 * values, clamped) of pixel (x, y) into `out`.
 */
export function rgbReader(
  buf: Uint8Array,
  layout: readonly PlaneLayout[],
  d: FrameDesc,
): (x: number, y: number, out: Float64Array) => void {
  const { format } = d;
  if (!isSupportedFormat(format)) throw new Error(`unsupported frame format ${format}`);
  const p0 = layout[0];
  if (format === "NV12" || format === "I420") {
    const conv = yuvConversion(d.matrix, d.fullRange);
    const nv12 = format === "NV12";
    return (x, y, out) => {
      const Y = buf[p0.offset + y * p0.stride + x];
      let U: number;
      let V: number;
      if (nv12) {
        const o = layout[1].offset + (y >> 1) * layout[1].stride + (x >> 1) * 2;
        U = buf[o];
        V = buf[o + 1];
      } else {
        U = buf[layout[1].offset + (y >> 1) * layout[1].stride + (x >> 1)];
        V = buf[layout[2].offset + (y >> 1) * layout[2].stride + (x >> 1)];
      }
      const yf = conv.fullRange ? Y / 255 : (Y - 16) / 219;
      const cb = conv.fullRange ? (U - 128) / 255 : (U - 128) / 224;
      const cr = conv.fullRange ? (V - 128) / 255 : (V - 128) / 224;
      out[0] = clamp01(yf + conv.kr * cr);
      out[1] = clamp01(yf - conv.kgb * cb - conv.kgr * cr);
      out[2] = clamp01(yf + conv.kb * cb);
    };
  }
  const bgr = format === "BGRA" || format === "BGRX";
  return (x, y, out) => {
    const o = p0.offset + y * p0.stride + x * 4;
    out[0] = buf[o + (bgr ? 2 : 0)] / 255;
    out[1] = buf[o + 1] / 255;
    out[2] = buf[o + (bgr ? 0 : 2)] / 255;
  };
}

/**
 * Grid features of one frame copied with `VideoFrame.copyTo` (`layout` = its result). Returns the core's GridArray
 * layout as float64, already rounded by `roundFeature`: cell_rgb 16x3 (row-major, row 0 on top), cell_clip 16x2.
 */
export function gridFeatures(buf: Uint8Array, layout: readonly PlaneLayout[], d: FrameDesc): Float64Array {
  const { width: w, height: h } = d;
  const read = rgbReader(buf, layout, d);
  if (w < GRID_SIDE * STEP_PX || h < GRID_SIDE * STEP_PX) throw new Error(`frame ${w}x${h} too small`);
  const sum = new Float64Array(CELLS * 3);
  const clip = new Float64Array(CELLS * 2);
  const count = new Float64Array(CELLS);
  const rgb = new Float64Array(3);
  for (let y = 0; y < h; y += STEP_PX) {
    const rowBase = Math.min(GRID_SIDE - 1, Math.floor((y * GRID_SIDE) / h)) * GRID_SIDE;
    for (let x = 0; x < w; x += STEP_PX) {
      read(x, y, rgb);
      const c = rowBase + Math.min(GRID_SIDE - 1, Math.floor((x * GRID_SIDE) / w));
      sum[c * 3] += rgb[0];
      sum[c * 3 + 1] += rgb[1];
      sum[c * 3 + 2] += rgb[2];
      if (rgb[0] >= CLIP) clip[c * 2]++;
      if (rgb[1] >= CLIP) clip[c * 2 + 1]++;
      count[c]++;
    }
  }
  const out = new Float64Array(GRID_LEN);
  for (let c = 0; c < CELLS; c++) {
    const n = count[c];
    for (let k = 0; k < 3; k++) out[c * 3 + k] = roundFeature(sum[c * 3 + k] / n);
    for (let k = 0; k < 2; k++) out[CELLS * 3 + c * 2 + k] = roundFeature(clip[c * 2 + k] / n);
  }
  return out;
}
