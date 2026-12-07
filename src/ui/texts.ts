// Screen texts. Hints and the irregular-intervals note are the spec's wording (spec v2 §4.17, spec v1.2 §7.6);
// nothing here names a diagnosis (R15).

import type { FailureReason, HintName, SessionResult, StateName } from "../core/codes";

export const STATE_TEXT: Record<StateName, string> = {
  IDLE: "Готов к замеру",
  PREPARING: "Включаю камеру",
  WAITING_FINGER: "Положите палец",
  SETTLING: "Подстраиваюсь",
  MEASURING: "Держите палец неподвижно",
  COMPLETED: "Готово",
  FAILED: "Замер не удался",
};

export const HINT_TEXT: Record<HintName, string> = {
  NONE: "",
  PLACE_FINGER: "Положите палец на камеру и вспышку",
  COVER_LENS: "Палец сдвинут — накройте объектив целиком",
  COVER_FLASH: "Накройте вспышку плотнее",
  NO_PULSE: "Не видно пульса. Прижмите палец слабее и не двигайтесь",
  HOLD_STILL: "Не двигайте телефон и палец",
  TORCH_UNAVAILABLE: "Телефон нагрелся, вспышка выключена",
  LOW_FPS: "Камера не успевает — закройте другие приложения",
  AMBIGUOUS: "Сигнал неоднозначный. Держите палец неподвижно",
};

/** Failure: the reason and what to do (spec §8.4: a failure always comes with a reason and an action). */
export const FAILURE_TEXT: Record<FailureReason, string> = {
  interrupted:
    "Замер прерван: страница ушла в фон, замер остановили или камера перестала давать кадры. Начните заново.",
  torch_unavailable: "Вспышка не включилась. Если телефон нагрелся — дайте ему остыть и попробуйте снова.",
  no_finger: "Палец не найден за 20 с. Нажмите «Измерить снова» и сразу накройте подушечкой пальца камеру и вспышку.",
  low_fps: "Камера не успевает. Закройте другие приложения и попробуйте снова.",
  partial_cover: "Палец закрывал объектив не целиком. Накройте подушечкой пальца объектив и вспышку.",
  motion: "Мешало движение. Положите руку на стол и не двигайте телефон.",
  no_pulse: "Пульс не виден. Прижмите палец слабее и не двигайтесь.",
  low_quality: "Сигнал слишком неровный для итога. Попробуйте ещё раз и держите палец неподвижно.",
};

/** D22: the finger was gone > 2 s and the measurement went back to waiting. */
export const RESET_TEXT = "Палец убран, замер сброшен — положите палец снова";
/** After that reset, until the new attempt has clean time. */
export const RESTARTED_TEXT = "Замер идёт заново — палец отрывался";
/** Measuring, but the core has no pulse yet (no live number). */
export const SEARCHING_TEXT = "Ищу пульс — держите палец неподвижно, не давите";
/** A failed measurement in the list of previous ones. */
export const FAILURE_SHORT: Record<FailureReason, string> = {
  interrupted: "прерван",
  torch_unavailable: "вспышка не включилась",
  no_finger: "нет пальца",
  low_fps: "камера не успевала",
  partial_cover: "палец не накрывал камеру",
  motion: "движение",
  no_pulse: "пульс не виден",
  low_quality: "сигнал неровный",
};

export const QUALITY_TEXT = { good: "хорошо", fair: "удовлетворительно" } as const;

export const IRREGULAR_TEXT =
  "Интервалы между ударами сильно различаются — число может быть неточным. Если вас беспокоит сердце, обратитесь к врачу.";
export const ALTERNATING_TEXT = "Форма пульсовой волны чередуется — число может быть неточным.";
export const EARLY_TEXT = "Замер короче обычного.";
export const DOCTOR_TEXT =
  "Это тестовая версия, не медицинское изделие. Если вас беспокоит самочувствие или сердце — проверьтесь у врача.";

export interface ResultView {
  headline: string;
  quality: string;
  notes: string[];
}

export const CORE_ERROR_TEXT = "Ошибка ядра — замер не завершён. Сохраните запись: по ней разберут, что случилось.";

export function resultView(r: SessionResult | null): ResultView {
  if (!r) return { headline: "—", quality: "", notes: [CORE_ERROR_TEXT] };
  if (r.status === "completed" && r.pulse_bpm !== null) {
    const notes: string[] = [];
    if (r.rhythm_note === "irregular_intervals") notes.push(IRREGULAR_TEXT);
    if (r.rhythm_note === "alternating") notes.push(ALTERNATING_TEXT);
    if (r.log?.early === true) notes.push(EARLY_TEXT);
    return {
      headline: String(r.pulse_bpm),
      quality: r.quality ? `Оценка: ${QUALITY_TEXT[r.quality]}` : "",
      notes,
    };
  }
  const reason = r.failure_reason ?? "low_quality";
  const ambiguous = r.log?.check_a === false;
  return {
    headline: "—",
    quality: "",
    notes: [ambiguous ? `${HINT_TEXT.AMBIGUOUS}. ${FAILURE_TEXT.low_quality}` : FAILURE_TEXT[reason]],
  };
}
