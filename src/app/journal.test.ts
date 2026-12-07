// The general journal (D31): kept across reloads, capped to the newest lines, safe without storage.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Journal, MAX } from "./journal";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("journal", () => {
  it("survives a reload once written, and keeps the newest MAX lines", () => {
    const storage = memoryStorage();
    const a = new Journal(storage);
    for (let i = 0; i < MAX + 5; i++) a.add("page", `line ${i}`);
    expect(new Journal(storage).all()).toHaveLength(0); // not written yet (debounced)
    vi.advanceTimersByTime(1000);
    const b = new Journal(storage).all();
    expect(b).toHaveLength(MAX);
    expect(b[0].text).toBe("line 5");
    expect(b.at(-1)?.text).toBe(`line ${MAX + 4}`);
  });

  it("clear empties it in storage too", () => {
    const storage = memoryStorage();
    const a = new Journal(storage);
    a.add("page", "old");
    a.flush();
    a.clear();
    expect(new Journal(storage).all()).toEqual([]);
  });

  it("works in memory when storage throws", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {},
    };
    const j = new Journal(broken);
    j.add("error", "x");
    j.flush();
    expect(j.all().map((l) => l.text)).toEqual(["x"]);
  });
});
