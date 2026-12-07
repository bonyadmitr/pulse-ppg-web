// Replay of a recording file through a session (design §6.2), shared by the worker and the tests. An app recording
// delivers its events as recorded (before their frame); an emulated one (probe recordings, synthetic goldens) has
// camera events at their times and the platform answering the core (the runner's SETTLE answer, a 1 s gap = the
// watchdog). A recording that ends before the session did ends with INTERRUPTED, as a stopped camera would.

import type { EventName } from "../core/codes";
import { frameGrid, type ReplayInput } from "./recording";
import type { FrameInput } from "./runner";

/** Watchdog of the platform (A6): no frame for 1 s ends the session. */
export const WATCHDOG_S = 1;

export interface ReplaySink {
  readonly ended: boolean;
  readonly lastFrameT: number | null;
  frame(f: FrameInput): void;
  event(type: EventName, value?: number): void;
  eventAt(tS: number, type: EventName, value?: number): void;
}

export interface ReplayControl {
  /** Called before every frame: pacing, yielding to messages. */
  pace?: (tS: number, index: number) => Promise<void> | void;
  /** Checked after pacing: a stop request ends the replay like a stopped camera. */
  stopped?: () => boolean;
}

export type ReplayEnd = "session ended" | "end of recording" | "stopped" | "gap in the recording";

export async function replayRecording(rec: ReplayInput, sink: ReplaySink, ctl: ReplayControl = {}): Promise<ReplayEnd> {
  const grid = new Float64Array(80);
  let ei = 0;
  let end: ReplayEnd = "end of recording";
  for (let i = 0; i < rec.frames.length && !sink.ended; i++) {
    const f = rec.frames[i];
    if (rec.emulated) {
      const prev = sink.lastFrameT;
      if (prev !== null && f.t_s - prev > WATCHDOG_S) {
        end = "gap in the recording";
        break;
      }
      while (ei < rec.events.length && rec.events[ei].t_s <= f.t_s && !sink.ended) {
        const e = rec.events[ei++];
        sink.eventAt(e.t_s, e.type, e.value);
      }
    } else {
      while (ei < rec.events.length && rec.events[ei].before_frame === i && !sink.ended) {
        const e = rec.events[ei++];
        sink.eventAt(e.t_s, e.type, e.value);
      }
    }
    if (sink.ended) break;
    await ctl.pace?.(f.t_s, i);
    if (ctl.stopped?.()) {
      end = "stopped";
      break;
    }
    sink.frame({
      tS: f.t_s,
      grid: frameGrid(f, grid),
      dropped: f.dropped_since_prev,
      accel: f.accel_hp_g ?? Number.NaN,
      torch: f.torch_level ?? Number.NaN,
      lensId: f.lens_id,
    });
  }
  if (!rec.emulated && end === "end of recording") {
    for (; ei < rec.events.length && !sink.ended; ei++) {
      const e = rec.events[ei];
      sink.eventAt(e.t_s, e.type, e.value);
    }
  }
  if (sink.ended) return "session ended";
  if (sink.lastFrameT !== null) sink.event("INTERRUPTED");
  return end;
}
