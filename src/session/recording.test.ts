import { describe, expect, it } from "vitest";
import { parseRecording } from "./recording";

const frame = (t: number) => ({
  t_s: t,
  cell_rgb: Array.from({ length: 16 }, () => [0.6, 0.1, 0.05]),
  cell_clip: Array.from({ length: 16 }, () => [0, null]),
});

const file = (extra: Record<string, unknown>, events: unknown[]) =>
  JSON.stringify({ ...extra, input: { frames: [frame(1), frame(1.02)], events } });

describe("parseRecording", () => {
  it("app recordings keep events in delivery order with before_frame", () => {
    const r = parseRecording(file({}, [{ t_s: 1, type: "EXPOSURE_LOCKED", value: 0, before_frame: 1 }]));
    expect(r.emulated).toBe(false);
    expect(r.events[0]).toEqual({ before_frame: 1, t_s: 1, type: "EXPOSURE_LOCKED", value: 0 });
    expect(r.frames[0].dropped_since_prev).toBe(0);
    expect(r.frames[0].accel_hp_g).toBeNull();
  });

  it("emulated recordings (probe, goldens) schedule events by time and need no before_frame", () => {
    const r = parseRecording(
      file({ platform_emulated: true }, [
        { t_s: 1.5, type: "INTERRUPTED" },
        { t_s: 1.01, type: "TORCH_LEVEL_CHANGED", value: 1 },
      ]),
    );
    expect(r.emulated).toBe(true);
    expect(r.events.map((e) => e.type)).toEqual(["TORCH_LEVEL_CHANGED", "INTERRUPTED"]);
  });

  it("rejects what the core on the phone would have read differently", () => {
    expect(() => parseRecording("{")).toThrow(/not JSON/);
    expect(() => parseRecording(file({}, [{ t_s: 1, type: "NOPE", before_frame: 0 }]))).toThrow(/unknown type/);
    expect(() => parseRecording(file({}, [{ t_s: 1, type: "INTERRUPTED", before_frame: 3 }]))).toThrow(/before_frame/);
    expect(() =>
      parseRecording(
        file({}, [
          { t_s: 1, type: "INTERRUPTED", before_frame: 2 },
          { t_s: 1, type: "INTERRUPTED", before_frame: 1 },
        ]),
      ),
    ).toThrow(/delivery order/);
    const bad = JSON.parse(file({}, []));
    bad.input.frames[1].dropped_since_prev = 1.5;
    expect(() => parseRecording(JSON.stringify(bad))).toThrow(/dropped/);
    bad.input.frames[1] = { t_s: 2, cell_rgb: [[1, 2, 3]], cell_clip: [] };
    expect(() => parseRecording(JSON.stringify(bad))).toThrow(/16x3/);
  });
});
