/* tslint:disable */
/* eslint-disable */

/** Float32Array(80): cell_rgb 16x3 (row-major cells, row 0 on top), then cell_clip 16x2 (NaN = unknown). */
export type GridArray = Float32Array;
/** Float64Array(9): dropped_since_prev (NaN = 0), accel_hp_g, exposure_s, iso, wb_r, wb_g, wb_b, torch_level,
 *  lens_id; NaN = unknown. t_s must be finite and on the frame clock; events carry the t_s of the last frame.
 *  A thrown "unreachable" RuntimeError means a core panic: create a new PpgCore. */
export type MetaArray = Float64Array;
/** Float64Array(12): state, clean_s, target_s, live_bpm, window_quality, hint, wave_sample, beat (0/1),
 *  command type, command a, b, c. Codes as in spec §10 (SessionState, Quality, Hint, CommandType). */
export type UpdateArray = Float64Array;



export class PpgCore {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Debug snapshot as JSON (design §6.3); cheap, does not change decisions.
     */
    debug(): string;
    /**
     * §7.5 result as JSON; a session that has not ended is reported as interrupted.
     */
    finalize(): string;
    /**
     * Clean time and RR of the result without the rounding of the §7.5 JSON.
     */
    finalize_unrounded(): string;
    constructor();
    /**
     * `kind`: CaptureEvent type code of spec §10 (1 EXPOSURE_LOCKED ... 8 INTERRUPTED). Give it the `t_s` of the
     * last frame pushed (design §4.3).
     */
    push_event(t_s: number, kind: number, value: number): void;
    /**
     * Returns the CoreUpdate as `UpdateArray`.
     */
    push_frame(t_s: number, grid: Float32Array | number[], meta: Float64Array | number[]): Float64Array;
    /**
     * Starts a new session (discards the previous one). `config_json`: `{"model_id", "mode", "wb_locked",
     * "linear_rgb"}`, missing keys keep the defaults; mode is "ios" | "android" | "web_locked" | "web_floating".
     */
    start(config_json: string): void;
    /**
     * SessionState code; Idle (0) before `start`.
     */
    state(): number;
}

/**
 * Core version, algorithm version and the commit it was built from.
 */
export function core_version(): string;

/**
 * Whole replay of a recording or golden JSON inside WebAssembly: the summary JSON of `ppg-replay --summary`.
 */
export function replay_summary(name: string, input_json: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_ppgcore_free: (a: number, b: number) => void;
    readonly core_version: () => [number, number];
    readonly ppgcore_debug: (a: number) => [number, number, number, number];
    readonly ppgcore_finalize: (a: number) => [number, number, number, number];
    readonly ppgcore_finalize_unrounded: (a: number) => [number, number, number, number];
    readonly ppgcore_new: () => number;
    readonly ppgcore_push_event: (a: number, b: number, c: number, d: number) => [number, number];
    readonly ppgcore_push_frame: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly ppgcore_start: (a: number, b: number, c: number) => [number, number];
    readonly ppgcore_state: (a: number) => number;
    readonly replay_summary: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
