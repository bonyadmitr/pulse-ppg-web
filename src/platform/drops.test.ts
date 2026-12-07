import { describe, expect, it } from "vitest";
import { DropCounter } from "./drops";

describe("DropCounter", () => {
  const P = 1 / 60;

  it("counts frames missing between timestamps by the median period", () => {
    const d = new DropCounter();
    let t = 1000;
    const advance = (periods: number) => {
      t += periods * P;
      return d.push(t);
    };
    const got = Array.from({ length: 30 }, () => advance(1));
    expect(got.every((n) => n === 0)).toBe(true);
    expect(advance(3)).toBe(2);
    expect(advance(1)).toBe(0);
    expect(advance(1.4)).toBe(0);
    expect(advance(1.6)).toBe(1);
  });

  it("first frame and non-increasing timestamps count nothing", () => {
    const d = new DropCounter();
    expect(d.push(5)).toBe(0);
    expect(d.push(5)).toBe(0);
    expect(d.push(4.9)).toBe(0);
  });

  it("follows a camera that switches to 30 fps", () => {
    const d = new DropCounter();
    let t = 0;
    const advance = (periods: number) => {
      t += periods * P;
      return d.push(t);
    };
    for (let i = 0; i < 60; i++) advance(1);
    const slow = Array.from({ length: 90 }, () => advance(2));
    expect(slow.slice(-30).every((n) => n === 0)).toBe(true);
  });
});
