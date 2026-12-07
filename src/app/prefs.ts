// Choices made once on this phone (design §4.3): the camera (deviceId and its label — labels are localized, so no
// search by string) and the phone model. localStorage can be missing or throw (private mode): then nothing is kept.

export interface Prefs {
  cameraId: string | null;
  cameraLabel: string | null;
  model: string;
}

const KEY = "pulse-ppg.prefs.v1";

/** A guess from the screen, only as the preselected option. */
export function guessModel(): string {
  const s = `${screen.width}x${screen.height}`;
  if (s === "390x844") return "iPhone 12";
  if (s === "393x852") return "iPhone 16";
  return "other";
}

export function loadPrefs(): Prefs | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<Prefs>;
    return typeof p.model === "string"
      ? { cameraId: p.cameraId ?? null, cameraLabel: p.cameraLabel ?? null, model: p.model }
      : null;
  } catch {
    return null;
  }
}

export function savePrefs(p: Prefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // not kept: asked again next time
  }
}
