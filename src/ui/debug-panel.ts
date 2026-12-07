// "Debug" panel (design §6.3): camera, frame rate and timing, finger features, the 15 candidates once a second,
// beats and RR with flags, the journal and the result JSON.

import type { DebugSnapshot, SessionResult } from "../core/codes";
import type { LogEntry, Stats } from "../worker/protocol";
import { byId, fmt, h } from "./dom";

const LOG_MAX = 400;

export class DebugPanel {
  private readonly root = byId("debug");
  private readonly camera = byId("dbg-camera");
  private readonly stats = byId("dbg-stats");
  private readonly finger = byId("dbg-finger");
  private readonly cands = byId<HTMLTableSectionElement>("dbg-candidates");
  private readonly beats = byId("dbg-beats");
  private readonly log = byId<HTMLOListElement>("dbg-log");
  private readonly result = byId("dbg-result");

  /** Asked for by the user; the page hides it during a measurement but it keeps filling. */
  private enabled = false;

  get open(): boolean {
    return this.enabled;
  }

  toggle(): boolean {
    this.enabled = !this.enabled;
    this.root.hidden = !this.enabled;
    return this.enabled;
  }

  reset(): void {
    for (const el of [this.stats, this.finger, this.beats, this.result]) el.replaceChildren();
    this.cands.replaceChildren();
    this.log.replaceChildren();
  }

  showCamera(info: Record<string, unknown>): void {
    this.camera.textContent = JSON.stringify(info, null, 1);
  }

  showSnapshot(s: DebugSnapshot, st: Stats): void {
    this.stats.textContent =
      `кадров ${st.frames} · ${fmt(st.fps, 1)} к/с · пропущено ${st.dropped} · ` +
      `признаки ${fmt(st.featuresMs.mean)} / ${fmt(st.featuresMs.max)} мс · ` +
      `ядро ${fmt(st.coreMs.mean)} / ${fmt(st.coreMs.max)} мс (среднее / макс за 1 с)`;
    const c = s.contact;
    this.finger.textContent = c
      ? `rg ${fmt(c.rg)} · rb ${fmt(c.rb)} · L ${fmt(c.luma, 3)} · cov_cv ${fmt(c.cov_cv, 3)} · ` +
        `dark ${fmt(c.dark_cells, 0)} · clip_R ${fmt(c.clip_r, 3)} · R ${fmt(c.mean_r, 3)} · ` +
        `палец ${s.finger ? "да" : "нет"}${s.finger_raw === s.finger ? "" : ` (кадр: ${s.finger_raw ? "да" : "нет"})`} · ` +
        `fps ${fmt(s.fps, 1)}${s.fps_ok ? "" : " (мало)"}`
      : "кадров ещё нет";
    if (s.candidates.length === 0 && (s.state === "COMPLETED" || s.state === "FAILED")) return;
    this.cands.replaceChildren(
      ...s.candidates.map((k, i) => {
        const flags = [k.alt && "alt", k.ambiguous && "amb", k.invalid && "inv"].filter(Boolean).join(" ");
        const tr = h(
          "tr",
          {},
          h("td", {}, k.name),
          h("td", {}, fmt(k.snr_db, 1)),
          h("td", {}, fmt(k.coherence)),
          h("td", {}, k.level),
          h("td", {}, fmt(k.score)),
          h("td", {}, fmt(k.t_hat_s, 3)),
          h("td", {}, k.t_hat_source),
          h("td", {}, fmt(k.r_med)),
          h("td", {}, fmt(k.q)),
          h("td", {}, flags),
        );
        if (s.working === i) tr.className = "working";
        return tr;
      }),
    );
    const beats = s.beats.map((b) => `${fmt(b.t_s, 2)} ${b.outcome} ${fmt(b.corr)}`).join("\n");
    const rr = s.rr.map((r) => `${fmt(r.t_s, 2)} ${fmt(Number(r.rr_s) * 1000, 0)} мс ${r.flag}`).join("\n");
    const segs = s.segments.map((g) => `${fmt(g.t0_s, 1)}+${fmt(g.duration_s, 1)} с`).join(", ");
    this.beats.textContent = `отрезки: ${segs || "—"}\n\nудары (t, исход, corr):\n${beats || "—"}\n\nRR:\n${rr || "—"}`;
  }

  addLog(e: LogEntry): void {
    const t = e.t === null ? "    —" : e.t.toFixed(2).padStart(6);
    this.log.append(h("li", { class: `log-${e.kind}` }, `${t}  ${e.kind.padEnd(8)} ${e.text}`));
    while (this.log.children.length > LOG_MAX) this.log.firstElementChild?.remove();
  }

  showResult(r: SessionResult): void {
    this.result.textContent = JSON.stringify(r, null, 1);
  }
}
