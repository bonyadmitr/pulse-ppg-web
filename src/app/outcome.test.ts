// What the page does with a finished session: the cases behind «Отмена», no finger, failures before the finger and
// the reset attempt (D29, D30).

import { describe, expect, it } from "vitest";
import type { Recording } from "../session/recording";
import { outcomeOf } from "./outcome";

const rec = (source: "app" | "replay", states: string[]): Recording =>
  ({ source, updates: states.map((state) => ({ state })) }) as unknown as Recording;
const plain = { restart: false, cancelled: false };

describe("after a session", () => {
  it("a result is shown and kept", () => {
    expect(outcomeOf(rec("app", ["WAITING_FINGER", "MEASURING", "COMPLETED"]), plain)).toEqual({
      show: true,
      store: true,
    });
  });

  it("a failure before the finger is shown but not kept: no finger, torch, watchdog", () => {
    expect(outcomeOf(rec("app", ["PREPARING", "FAILED"]), plain)).toEqual({ show: true, store: false });
  });

  it("«Отмена» goes home; the attempt is kept only if the finger reached the measurement", () => {
    const cancelled = { restart: false, cancelled: true };
    expect(outcomeOf(rec("app", ["WAITING_FINGER"]), cancelled)).toEqual({
      show: false,
      store: false,
    });
    expect(outcomeOf(rec("app", ["MEASURING"]), cancelled)).toEqual({
      show: false,
      store: true,
    });
  });

  it("a reset attempt is kept and not shown; a replay is shown and never kept", () => {
    expect(outcomeOf(rec("app", ["MEASURING", "WAITING_FINGER"]), { ...plain, restart: true })).toEqual({
      show: false,
      store: true,
    });
    expect(outcomeOf(rec("replay", ["MEASURING"]), plain)).toEqual({ show: true, store: false });
  });
});
