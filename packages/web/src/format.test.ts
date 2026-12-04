import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultTempUnit,
  fmtHashrate,
  fmtNum,
  fmtPayoutEta,
  fmtRemaining,
  fmtTemp,
  pickHashrateUnit,
  tempFromInput,
  tempInputValue,
} from "./format.js";

describe("web formatting helpers", () => {
  it("shows GPU temperatures in whole degrees of the chosen unit", () => {
    expect(fmtTemp(71.29)).toBe("71°C");
    expect(fmtTemp(71.29, "F")).toBe("160°F");
    expect(fmtTemp(67, "C")).toBe("67°C");
    expect(fmtTemp(null, "F")).toBe("–");
  });

  it("edits °C thresholds in the chosen unit without drift", () => {
    expect(tempInputValue(85, "F")).toBe(185);
    expect(tempInputValue(85, "C")).toBe(85);
    expect(tempInputValue(83.3, "C")).toBe(83.3);
    expect(tempFromInput(182, "F")).toBe(83.3);
    expect(tempInputValue(tempFromInput(182, "F"), "F")).toBe(182);
    expect(tempFromInput(80, "C")).toBe(80);
  });

  it("suggests °F for US browsers and °C elsewhere", () => {
    expect(defaultTempUnit("en-US")).toBe("F");
    expect(defaultTempUnit("en-GB")).toBe("C");
    expect(defaultTempUnit("de-DE")).toBe("C");
    expect(defaultTempUnit("")).toBe("C");
    expect(defaultTempUnit("en-US-u-ca-gregory")).toBe("F");
    expect(defaultTempUnit("en-US-posix")).toBe("F");
    expect(defaultTempUnit("es-US")).toBe("F");
    expect(defaultTempUnit("en-AU")).toBe("C");
  });

  describe("with the browser's own language (what the setup wizard uses)", () => {
    afterEach(() => vi.unstubAllGlobals());
    it("reads navigator.language", () => {
      vi.stubGlobal("navigator", { language: "en-US" });
      expect(defaultTempUnit()).toBe("F");
      vi.stubGlobal("navigator", { language: "fr-FR" });
      expect(defaultTempUnit()).toBe("C");
    });
  });

  it("formats numbers and hashrates cleanly", () => {
    expect(fmtNum(null)).toBe("--");
    expect(fmtNum(1.234, 2)).toBe("1.23");
    expect(fmtHashrate(0)).toBe("--");
    expect(fmtHashrate(121.6e12)).toBe("121.6 TH/s");
    expect(fmtHashrate(85.2e9)).toBe("85.2 GH/s");
    expect(pickHashrateUnit([60e12, 120e12])).toEqual({ div: 1e12, unit: " TH" });
  });

  it("formats remaining pause durations", () => {
    expect(fmtRemaining(100_000 + 90 * 60_000, 100_000)).toBe("1h 30m");
    expect(fmtRemaining(100_000 + 15 * 60_000, 100_000)).toBe("15m");
    expect(fmtRemaining(50_000, 100_000)).toBe("0m");
  });

  it("formats payout ETA states", () => {
    expect(fmtPayoutEta({ state: "unknown", payoutAt: null })).toBe("--");
    expect(fmtPayoutEta({ state: "ready", payoutAt: "2026-12-02T12:09:00Z" })).toContain("confirmed");
    expect(fmtPayoutEta({ state: "maturing", payoutAt: "2026-12-02T12:09:00Z" })).toContain("pending");
    expect(fmtPayoutEta({ state: "earning", payoutAt: "2026-12-02T12:09:00Z" }, 19_400)).toContain("5.4 h");
  });
});
