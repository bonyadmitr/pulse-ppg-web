// The ring of the measurement (D33): it starts with the measurement and never jumps or goes back. The core credits
// clean time in steps (D24: a segment's first agreement credits its earlier windows at once), so while the clean share
// stands still the ring creeps on over part of what is left; a credit then takes in that creep, or, when the ring is
// ahead of it, the rest of the ring is spread over the clean time still missing, so it closes when the core completes.

/** While the clean share stands still the ring creeps towards this part of what is left (before any credit: 25 %). */
export const CREEP_SHARE = 0.25;
const CREEP_TAU_S = 5;
/** Fastest fill, share per second: the clean share grows at 1/18 per second, a credit at once can be ~0.5. */
export const MAX_RATE = 0.15;
/** A longer pause between updates (a stalled camera) does not let the ring jump. */
const MAX_DT_S = 0.5;

export interface Ring {
  /** The share drawn, 0..1. */
  shown: number;
  /** Seconds since the measurement started, at the last step. */
  t: number;
  /** The ring maps the clean share c onto at + (1 - at) * (c - clean) / (1 - clean) from this point. */
  anchor: { at: number; clean: number };
  /** The largest clean share so far and when it last grew. */
  clean: number;
  grewAt: number;
}

export const RING_START: Ring = { shown: 0, t: 0, anchor: { at: 0, clean: 0 }, clean: 0, grewAt: 0 };

function mapped(r: Ring, clean: number): number {
  const { at, clean: c0 } = r.anchor;
  return at + ((1 - at) * (clean - c0)) / (1 - c0);
}

/** Where the ring heads: the mapped clean share and the creep since the clean share last grew. */
function goalOf(r: Ring, t: number): number {
  const base = mapped(r, r.clean);
  return base + (1 - base) * CREEP_SHARE * (1 - Math.exp(-(t - r.grewAt) / CREEP_TAU_S));
}

/** `t`: seconds since the measurement started; `real`: the core's clean share (clean / target), 0..1. */
export function stepRing(r: Ring, t: number, real: number): Ring {
  const clean = Math.max(0, Math.min(1, real));
  let next: Ring = { ...r, t };
  if (clean > r.clean) {
    const before = goalOf(r, t);
    const anchor = clean < 1 && before > mapped(r, clean) ? { at: before, clean } : r.anchor;
    next = { ...next, anchor, clean, grewAt: t };
  }
  const dt = Math.min(MAX_DT_S, Math.max(0, t - r.t));
  const shown = clean >= 1 ? 1 : Math.min(Math.max(r.shown, goalOf(next, t)), r.shown + MAX_RATE * dt);
  return { ...next, shown };
}
