// The camera chosen once on this phone (design §4.3): its deviceId and label — labels are localized, so no search
// by string. The phone model is not asked: the recording carries the screen size and the user agent.
// localStorage can be missing or throw (private mode): then nothing is kept.

export interface Prefs {
  cameraId: string | null;
  cameraLabel: string | null;
}

const KEY = "pulse-ppg.prefs.v1";

export function loadPrefs(): Prefs | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<Prefs>;
    return typeof p.cameraId === "string" ? { cameraId: p.cameraId, cameraLabel: p.cameraLabel ?? null } : null;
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
