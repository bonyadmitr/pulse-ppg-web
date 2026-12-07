// A recording leaves the phone only by the user's tap (design §2 anti-goal): the share sheet if it takes files,
// otherwise a download.

import type { Recording } from "../session/recording";

export function fileName(rec: Recording): string {
  const model = String((rec.config?.model_id ?? "web").replace(/[^\w]+/g, "-"));
  return `ppg-${rec.source}-${model}-${rec.created.replace(/[:.]/g, "-")}.json`;
}

export function saveRecording(rec: Recording): Promise<"shared" | "downloaded" | "cancelled"> {
  return saveJson(fileName(rec), rec);
}

export async function saveJson(name: string, value: unknown): Promise<"shared" | "downloaded" | "cancelled"> {
  const blob = new Blob([JSON.stringify(value)], { type: "application/json" });
  const file = new File([blob], name, { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return "shared";
    } catch (e) {
      if ((e as Error).name === "AbortError") return "cancelled";
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return "downloaded";
}
