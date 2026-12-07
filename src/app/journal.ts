// One journal across measurements (D31): page loads, taps, camera opening and closing, every attempt's start and end
// with its result, resets, errors — also those between measurements, which no recording holds. Kept in localStorage
// (the newest MAX lines, survives a reload); it leaves the phone in one file with the stored recordings
// (`bundle`). localStorage can be missing or throw (private mode): then the journal lives only in memory.

export interface JournalLine {
  /** Wall-clock time, ISO. */
  t: string;
  kind: string;
  text: string;
}

const KEY = "pulse-ppg.journal.v1";
export const MAX = 2000;
const SAVE_DELAY_MS = 1000;

export class Journal {
  private lines: JournalLine[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null = safeStorage(),
    private readonly now: () => Date = () => new Date(),
  ) {
    try {
      const raw = this.storage?.getItem(KEY);
      if (raw) this.lines = (JSON.parse(raw) as JournalLine[]).slice(-MAX);
    } catch {
      this.lines = [];
    }
  }

  add(kind: string, text: string): void {
    this.lines.push({ t: this.now().toISOString(), kind, text });
    if (this.lines.length > MAX) this.lines.splice(0, this.lines.length - MAX);
    this.timer ??= setTimeout(() => this.flush(), SAVE_DELAY_MS);
  }

  /** Writes now (also before the page goes to the background). */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      this.storage?.setItem(KEY, JSON.stringify(this.lines));
    } catch {
      // storage full or blocked: the journal stays in memory
    }
  }

  all(): JournalLine[] {
    return [...this.lines];
  }

  clear(): void {
    this.lines = [];
    try {
      this.storage?.removeItem(KEY);
    } catch {
      // nothing to remove
    }
  }
}

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
