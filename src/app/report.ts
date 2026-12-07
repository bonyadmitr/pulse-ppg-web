// The report file (D31, `pulse-ppg-bundle`): the general journal and the stored recordings, as string parts for a Blob
// so that each recording is serialized on its own (no second copy of all of them as one string).

import type { JournalLine } from "./journal";

export interface ReportHead {
  format: "pulse-ppg-bundle";
  version: 1;
  created: string;
  core: string;
  screen: string;
}

/** `recordings`: each already `JSON.stringify`-ed. The parts joined are one JSON object. */
export function reportParts(head: ReportHead, journal: JournalLine[], recordings: string[]): string[] {
  const open = `${JSON.stringify(head).slice(0, -1)},"journal":${JSON.stringify(journal)},"recordings":[`;
  return [open, ...recordings.map((r, i) => (i > 0 ? `,${r}` : r)), "]}"];
}

/** The report gzipped (D37: the numbers of a recording shrink ~4.5×, nothing is lost); null where the browser has no
 *  CompressionStream — then the plain JSON goes. `bundle-split.py` reads both. */
export async function gzipped(blob: Blob): Promise<Blob | null> {
  if (typeof CompressionStream === "undefined") return null;
  const stream = blob.stream().pipeThrough(new CompressionStream("gzip"));
  return new Blob([await new Response(stream).arrayBuffer()], { type: "application/gzip" });
}

/** «1,2 МБ» or «640 КБ». */
export function sizeText(bytes: number): string {
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1).replace(".", ",")} МБ`;
  return `${Math.max(1, Math.round(bytes / 1e3))} КБ`;
}
