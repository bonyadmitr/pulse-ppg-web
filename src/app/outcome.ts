// What the page does with a finished session (D29, D30): show it, keep it on the phone, or go back home.

import type { Recording } from "../session/recording";

export interface Outcome {
  /** Show the result screen (else back home). */
  show: boolean;
  /** Keep the recording in the list of previous measurements. */
  store: boolean;
}

/** The finger never reached the measurement. */
export function untouched(recording: Recording): boolean {
  return !recording.updates.some((u) => u.state === "SETTLING" || u.state === "MEASURING");
}

/**
 * `restart`: the attempt was reset by the core (finger gone > 2 s) and a new one follows — kept, not shown.
 * `cancelled`: «Отмена» or the page hidden — back home, kept only if the finger reached the measurement.
 * Otherwise the result is shown (a failure before the finger too: no finger, torch, watchdog), kept when the finger
 * reached the measurement. Replays are shown and never kept.
 */
export function outcomeOf(recording: Recording, flags: { restart: boolean; cancelled: boolean }): Outcome {
  const app = recording.source === "app";
  const touched = !untouched(recording);
  if (flags.restart) return { show: false, store: app };
  if (flags.cancelled) return { show: false, store: app && touched };
  return { show: true, store: app && touched };
}
