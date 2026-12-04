import { describe, expect, it } from "vitest";
import { fmtHashrate, fmtNum, fmtPayoutEta, fmtRemaining, fmtTempC, pickHashrateUnit } from "./format.js";

describe("web formatting helpers", () => {
  it("shows GPU temperatures in whole degrees", () => {
    expect(fmtTempC(71.29)).toBe("71°C");
    expect(fmtTempC(67)).toBe("67°C");
    expect(fmtTempC(null)).toBe("–");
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
