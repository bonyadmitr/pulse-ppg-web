import { describe, expect, it } from "vitest";
import { CELLS, type FrameDesc, gridFeatures, type PlaneLayout, yuvConversion } from "./features";

type Rgb = [number, number, number];
type Paint = (x: number, y: number) => Rgb;

const W = 64;
const H = 48;
const PAD = 8;

/** RGB (0..255) → Y'CbCr with the given matrix and range (inverse of the decoder under test). */
function encode([r, g, b]: Rgb, m: "bt601" | "bt709", full: boolean): Rgb {
  const [kr, kb] = m === "bt601" ? [0.299, 0.114] : [0.2126, 0.0722];
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const y = kr * R + (1 - kr - kb) * G + kb * B;
  const cb = (B - y) / (2 * (1 - kb));
  const cr = (R - y) / (2 * (1 - kr));
  const q = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return full
    ? [q(y * 255), q(128 + cb * 255), q(128 + cr * 255)]
    : [q(16 + y * 219), q(128 + cb * 224), q(128 + cr * 224)];
}

/** A planar or semi-planar YUV 4:2:0 frame with padded strides; chroma from the top-left pixel of each 2x2 block. */
function yuvFrame(format: "NV12" | "I420", paint: Paint, m: "bt601" | "bt709", full: boolean) {
  const yStride = W + PAD;
  const cw = W / 2;
  const ch = H / 2;
  const layout: PlaneLayout[] = [{ offset: 0, stride: yStride }];
  let size = yStride * H;
  if (format === "NV12") {
    layout.push({ offset: size + 4, stride: W + PAD });
    size += 4 + (W + PAD) * ch;
  } else {
    layout.push({ offset: size, stride: cw + PAD });
    size += (cw + PAD) * ch;
    layout.push({ offset: size, stride: cw + PAD });
    size += (cw + PAD) * ch;
  }
  const buf = new Uint8Array(size);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [Y, U, V] = encode(paint(x, y), m, full);
      buf[layout[0].offset + y * yStride + x] = Y;
      if (x % 2 === 0 && y % 2 === 0) {
        if (format === "NV12") {
          const o = layout[1].offset + (y / 2) * layout[1].stride + x;
          buf[o] = U;
          buf[o + 1] = V;
        } else {
          buf[layout[1].offset + (y / 2) * layout[1].stride + x / 2] = U;
          buf[layout[2].offset + (y / 2) * layout[2].stride + x / 2] = V;
        }
      }
    }
  }
  return { buf, layout };
}

function rgbaFrame(format: "RGBA" | "BGRA", paint: Paint) {
  const stride = W * 4 + PAD;
  const buf = new Uint8Array(stride * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = paint(x, y);
      const o = y * stride + x * 4;
      buf.set(format === "RGBA" ? [r, g, b, 255] : [b, g, r, 255], o);
    }
  }
  return { buf, layout: [{ offset: 0, stride }] };
}

const desc = (format: string, matrix: string | null, fullRange: boolean | null): FrameDesc => ({
  format,
  width: W,
  height: H,
  matrix,
  fullRange,
});

const cell = (g: Float64Array, c: number): Rgb => [g[c * 3], g[c * 3 + 1], g[c * 3 + 2]];
const clip = (g: Float64Array, c: number): [number, number] => [g[CELLS * 3 + c * 2], g[CELLS * 3 + c * 2 + 1]];

/** Finger-like red, a different colour per cell column, so a wrong cell mapping shows. */
const fingerPaint: Paint = (x, y) => [200 - Math.floor((x * 4) / W) * 30, 30 + Math.floor((y * 4) / H) * 10, 20];

/** Max |decoded − painted| over the cells; quantisation of 8-bit Y'CbCr allows about 0.006. */
function expectCells(g: Float64Array, tol: number) {
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const want = fingerPaint(col * (W / 4), row * (H / 4)).map((v) => v / 255);
      const got = cell(g, row * 4 + col);
      for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k])).toBeLessThan(tol);
    }
  }
}

describe("gridFeatures", () => {
  it("NV12 and I420, BT.601 full range (iPhone): cell means back to RGB within quantisation", () => {
    for (const format of ["NV12", "I420"] as const) {
      const { buf, layout } = yuvFrame(format, fingerPaint, "bt601", true);
      expectCells(gridFeatures(buf, layout, desc(format, "bt470bg", true)), 0.006);
    }
  });

  it("video range BT.709 decodes as such; reading it as full range is visibly wrong", () => {
    const { buf, layout } = yuvFrame("NV12", fingerPaint, "bt709", false);
    const right = gridFeatures(buf, layout, desc("NV12", "bt709", false));
    expectCells(right, 0.008);
    const wrong = gridFeatures(buf, layout, desc("NV12", "bt709", true));
    expect(cell(wrong, 0)[0]).toBeLessThan(cell(right, 0)[0] - 0.03);
    const red = yuvFrame("NV12", () => [255, 40, 30], "bt709", false);
    expect(clip(gridFeatures(red.buf, red.layout, desc("NV12", "bt709", false)), 5)[0]).toBe(1);
    expect(clip(gridFeatures(red.buf, red.layout, desc("NV12", "bt709", true)), 5)[0]).toBe(0);
  });

  it("missing colour space falls back to BT.709 video range and says so", () => {
    expect(yuvConversion(null, null)).toMatchObject({ matrix: "bt709", fullRange: false, assumed: true });
    expect(yuvConversion("smpte170m", true)).toMatchObject({ matrix: "bt601", fullRange: true, assumed: false });
    const { buf, layout } = yuvFrame("I420", fingerPaint, "bt709", false);
    expectCells(gridFeatures(buf, layout, desc("I420", null, null)), 0.008);
  });

  it("RGBA and BGRA give the same cells", () => {
    const a = rgbaFrame("RGBA", fingerPaint);
    const b = rgbaFrame("BGRA", fingerPaint);
    const ga = gridFeatures(a.buf, a.layout, desc("RGBA", null, null));
    expect(Array.from(gridFeatures(b.buf, b.layout, desc("BGRA", null, null)))).toEqual(Array.from(ga));
    expectCells(ga, 1e-6);
  });

  it("reads every 4th pixel in both directions: clipping shares count only sampled pixels", () => {
    const sampled: Paint = (x, y) =>
      x % 4 === 0 && y % 4 === 0 && x < W / 4 && y < H / 4 ? [255, 255, 0] : [100, 20, 20];
    const between: Paint = (x, y) => (x % 4 !== 0 || y % 4 !== 0 ? [255, 255, 255] : [100, 20, 20]);
    const s = rgbaFrame("RGBA", sampled);
    const g = gridFeatures(s.buf, s.layout, desc("RGBA", null, null));
    expect(clip(g, 0)).toEqual([1, 1]);
    for (let c = 1; c < CELLS; c++) expect(clip(g, c)).toEqual([0, 0]);
    const b = rgbaFrame("RGBA", between);
    const gb = gridFeatures(b.buf, b.layout, desc("RGBA", null, null));
    for (let c = 0; c < CELLS; c++) expect(clip(gb, c)).toEqual([0, 0]);
  });

  it("clip threshold is R >= 250 and G >= 250 separately; half a cell clipped gives 0.5", () => {
    const paint: Paint = (x) => (x < W / 8 ? [250, 249, 0] : [249, 250, 0]);
    const f = rgbaFrame("RGBA", paint);
    const g = gridFeatures(f.buf, f.layout, desc("RGBA", null, null));
    for (let c = 0; c < CELLS; c++) expect(clip(g, c)).toEqual(c % 4 === 0 ? [0.5, 0.5] : [0, 1]);
  });

  it("values are rounded to 1e-6, so the recording holds what the core got", () => {
    const f = rgbaFrame("RGBA", () => [1, 2, 3]);
    for (const v of gridFeatures(f.buf, f.layout, desc("RGBA", null, null))) {
      expect(Math.round(v * 1e6) / 1e6).toBe(v);
    }
  });

  it("rejects formats it cannot read instead of producing garbage", () => {
    expect(() => gridFeatures(new Uint8Array(16), [{ offset: 0, stride: 4 }], desc("NV21", null, null))).toThrow(
      /NV21/,
    );
  });
});
