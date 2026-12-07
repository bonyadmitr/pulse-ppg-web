// The report file parses as one JSON object whatever the number of recordings (bundle-split.py reads it).

import { describe, expect, it } from "vitest";
import { gzipped, type ReportHead, reportParts, sizeText } from "./report";

const head: ReportHead = { format: "pulse-ppg-bundle", version: 1, created: "c", core: "x", screen: "s" };
const journal = [{ t: "t", kind: "page", text: "tap: measure" }];

describe("report file", () => {
  it("gzips without loss", async () => {
    const text = JSON.stringify({ frames: Array.from({ length: 500 }, (_, i) => [i / 7, 0.5, 0.25]) });
    const gz = await gzipped(new Blob([text], { type: "application/json" }));
    expect(gz).not.toBeNull();
    expect((gz as Blob).size).toBeLessThan(text.length / 2);
    const back = await new Response((gz as Blob).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    expect(back).toBe(text);
  });

  it("is one JSON object with the journal and 0, 1 or 2 recordings", () => {
    for (const recs of [[], [{ a: 1 }], [{ a: 1 }, { b: [2, 3] }]]) {
      const parsed = JSON.parse(
        reportParts(
          head,
          journal,
          recs.map((r) => JSON.stringify(r)),
        ).join(""),
      );
      expect(parsed).toEqual({ ...head, journal, recordings: recs });
    }
  });

  it("says its size in MB, or in KB below 1 MB", () => {
    expect(sizeText(8_300_000)).toBe("8,3 МБ");
    expect(sizeText(640_000)).toBe("640 КБ");
    expect(sizeText(12)).toBe("1 КБ");
  });
});
