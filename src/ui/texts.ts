// Screen texts. Hints and the irregular-intervals note are the spec's wording (spec v2 §4.17, spec v1.2 §7.6);
// nothing here names a diagnosis (R15).

import type { FailureReason, HintName, SessionResult, StateName } from "../core/codes";

export const STATE_TEXT: Record<StateName, string> = {
  IDLE: "Готов к замеру",
  PREPARING: "Включаю камеру",
  WAITING_FINGER: "Слегка накройте подушечкой пальца камеру и вспышку, не давите",
  SETTLING: "Подстраиваюсь",
  MEASURING: "Продолжайте держать палец, не давите",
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
  AMBIGUOUS: "Уточняю ритм — продолжайте держать палец",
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

/** The core's quality grade is about the signal the pulse was counted from (short, for the list of measurements). */
export const QUALITY_TEXT = {
  good: "сигнал чистый",
  fair: "сигнал с помехами",
  approximate: "приблизительно",
} as const;
/** The same on the result, with what it means for the number. */
export const QUALITY_LINE = {
  good: "Сигнал чистый — пульс посчитан надёжно",
  fair: "Сигнал с помехами — число может быть менее точным",
  approximate: "Приблизительно — сигнал был неровным, число взято по устойчивому пульсу за время замера",
} as const;

export const IRREGULAR_TEXT =
  "Интервалы между ударами сильно различаются — число может быть неточным. Если вас беспокоит сердце, обратитесь к врачу.";
export const ALTERNATING_TEXT = "Форма пульсовой волны чередуется — число может быть неточным.";
export const EARLY_TEXT = "Замер короче обычного.";
export const DOCTOR_TEXT = "Не медицинское изделие. Если вас беспокоит самочувствие или сердце — проверьтесь у врача.";

export interface ResultView {
  headline: string;
  quality: string;
  notes: string[];
}

export const CORE_ERROR_TEXT =
  "Внутренняя ошибка — замер не завершён. Отправьте журнал (кнопка ниже), по нему разберут, что случилось.";

export function resultView(r: SessionResult | null): ResultView {
  if (!r) return { headline: "—", quality: "", notes: [CORE_ERROR_TEXT] };
  if (r.status === "completed" && r.pulse_bpm !== null) {
    const notes: string[] = [];
    if (r.rhythm_note === "irregular_intervals") notes.push(IRREGULAR_TEXT);
    if (r.rhythm_note === "alternating") notes.push(ALTERNATING_TEXT);
    if (r.log?.early === true) notes.push(EARLY_TEXT);
    return {
      headline: String(r.pulse_bpm),
      quality: r.quality ? QUALITY_LINE[r.quality] : "",
      notes,
    };
  }
  const reason = r.failure_reason ?? "low_quality";
  const ambiguous = r.log?.check_a === false;
  return {
    headline: "—",
    quality: "",
    notes: [ambiguous ? `Ритм не удалось уточнить. ${FAILURE_TEXT.low_quality}` : FAILURE_TEXT[reason]],
  };
}
