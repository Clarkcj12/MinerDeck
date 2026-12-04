import { describe, expect, it } from "vitest";
import { cToF, fToC, formatTemp } from "./temperature.js";

describe("temperature units", () => {
  it("converts between °C and °F", () => {
    expect(cToF(0)).toBe(32);
    expect(cToF(100)).toBe(212);
    expect(fToC(212)).toBe(100);
    expect(fToC(182)).toBe(83.3);
  });

  it("formats readings in whole degrees of the chosen unit", () => {
    expect(formatTemp(71.2)).toBe("71°C");
    expect(formatTemp(71.2, "F")).toBe("160°F");
    expect(formatTemp(85, "F")).toBe("185°F");
    expect(formatTemp(null, "F")).toBe("–");
    expect(formatTemp(Number.NaN)).toBe("–");
  });

  it("round-trips every whole °F threshold through °C storage", () => {
    for (let f = 104; f <= 239; f++) expect(Math.round(cToF(fToC(f)))).toBe(f);
  });
});
