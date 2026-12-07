export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing in index.html`);
  return el as T;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string>> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) if (v !== undefined) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

/** A number for a debug cell: fixed digits, "—" for NaN/null, the core's "NaN"/"Infinity" strings as is. */
export function fmt(v: number | string | null | undefined, digits = 2): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "string") return v === "NaN" ? "—" : v;
  return Number.isFinite(v) ? v.toFixed(digits) : "—";
}

/** CSS colour of a cell of the 4x4 grid (encoded 0..1 values as the core sees them). */
export function cellColor(r: number, g: number, b: number): string {
  const c = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return `rgb(${c(r)},${c(g)},${c(b)})`;
}

export function paintGrid(el: HTMLElement, rgb: ArrayLike<number>): void {
  if (el.children.length !== 16) {
    el.replaceChildren(...Array.from({ length: 16 }, () => h("i")));
  }
  for (let c = 0; c < 16; c++) {
    (el.children[c] as HTMLElement).style.background = cellColor(rgb[c * 3], rgb[c * 3 + 1], rgb[c * 3 + 2]);
  }
}
