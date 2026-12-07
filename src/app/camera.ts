// Camera access on the page (spec §9.2.1): the back camera chosen once, 640x480 and 60 fps only as `ideal` (a hard
// minimum fails on cameras that give fewer frames).

export interface CameraInfo {
  deviceId: string;
  label: string;
}

function constraints(deviceId: string | null): MediaStreamConstraints {
  const base = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 60 } };
  return {
    audio: false,
    video: deviceId ? { ...base, deviceId: { exact: deviceId } } : { ...base, facingMode: "environment" },
  };
}

export function cameraSupported(): boolean {
  return typeof navigator.mediaDevices?.getUserMedia === "function";
}

/** Opens the chosen camera; a camera that is gone (OverconstrainedError) falls back to any back camera. */
export async function openCamera(deviceId: string | null): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia(constraints(deviceId));
  } catch (e) {
    if (deviceId && (e as Error).name === "OverconstrainedError") {
      return navigator.mediaDevices.getUserMedia(constraints(null));
    }
    throw e;
  }
}

/** Video inputs with labels (labels appear only after a permission, so this asks for one first). */
export async function listCameras(): Promise<CameraInfo[]> {
  const probe = await navigator.mediaDevices.getUserMedia(constraints(null));
  for (const t of probe.getTracks()) t.stop();
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((d) => d.kind === "videoinput")
    .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `камера ${i + 1}` }));
}

/** Preselection: ultra-wide on iPhone 12 and 16 (D5); labels may be localized, so only a hint. */
export function preferredCamera(cams: CameraInfo[]): CameraInfo | undefined {
  return cams.find((c) => /ultra|сверхшир/i.test(c.label)) ?? cams.find((c) => /back|задн|environment/i.test(c.label));
}

export function stopStream(s: MediaStream | null): void {
  if (s) for (const t of s.getTracks()) t.stop();
}

export function describeError(e: unknown): string {
  const name = (e as Error)?.name ?? "Error";
  if (name === "NotAllowedError")
    return "Доступ к камере запрещён. Разрешите камеру для этого сайта в настройках Safari.";
  if (name === "NotFoundError") return "Камера не найдена.";
  if (name === "NotReadableError") return "Камера занята другим приложением.";
  return `Камера недоступна: ${name} ${(e as Error)?.message ?? ""}`.trim();
}
