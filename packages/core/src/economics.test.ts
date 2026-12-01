import { describe, expect, it } from "vitest";
import {
  breakEvenPrice,
  coinsPerDay,
  formatHashrate,
  heatCredit,
  estimatePayout,
  machineEconomics,
  monthProjectionKwh,
  powerCostPerDay,
  tuneScore,
} from "./economics.js";
import type { NetworkStats } from "./types.js";

// Kryptex Pearl pool info recorded 2026-11-30 (pool/info endpoint).
const PEARL: NetworkStats = {
  coin: "pearl",
  hashrate: 97_499_204_945_785_550_000,
  blockTimeSec: 194,
  blockReward: 2129.38109483,
  poolFee: 0.03,
};
const TH = 1e12;

describe("coinsPerDay", () => {
  it("matches the RTX 5070 measurement (121.6 TH/s on KRig, 0% dev fee)", () => {
    // 121.6e12 / 97.5e18 × (86400/194) × 2129.38 × 0.97 ≈ 1.147
    expect(coinsPerDay(121.6 * TH, PEARL)).toBeCloseTo(1.147, 3);
  });

  it("applies the miner dev fee (bzminer 2%)", () => {
    const krig = coinsPerDay(121.6 * TH, PEARL, 0);
    expect(coinsPerDay(121.6 * TH, PEARL, 0.02)).toBeCloseTo(krig * 0.98, 10);
  });

  it("is linear in hashrate (per-worker attribution is additive)", () => {
    const pc = coinsPerDay(121.6 * TH, PEARL);
    const laptop = coinsPerDay(60 * TH, PEARL);
    expect(coinsPerDay(181.6 * TH, PEARL)).toBeCloseTo(pc + laptop, 10);
  });

  it("returns 0 for no hashrate or broken network data", () => {
    expect(coinsPerDay(0, PEARL)).toBe(0);
    expect(coinsPerDay(1 * TH, { ...PEARL, hashrate: 0 })).toBe(0);
    expect(coinsPerDay(1 * TH, { ...PEARL, blockTimeSec: 0 })).toBe(0);
  });
});

describe("power and break-even", () => {
  it("prices power at a typical residential tariff", () => {
    expect(powerCostPerDay(139.4, 0.176)).toBeCloseTo(0.5888, 4); // 3.3456 kWh/day
  });

  it("computes the desktop's break-even price", () => {
    const e = machineEconomics({ hashrate: 121.6 * TH, watts: 139.4, devFee: 0 }, PEARL, 1.7, 0.176);
    expect(e.breakEven).toBeCloseTo(0.5888 / 1.147, 2); // ≈ $0.513 per PEARL
    expect(e.profitPerDay).toBeCloseTo(1.147 * 1.7 - 0.5888, 2);
  });

  it("never guesses unknown wattage", () => {
    const e = machineEconomics({ hashrate: 60 * TH, watts: null, devFee: 0 }, PEARL, 1.7, 0.176);
    expect(e.powerCostPerDay).toBeNull();
    expect(e.profitPerDay).toBeNull();
    expect(e.breakEven).toBeNull();
    expect(e.revenuePerDay).toBeGreaterThan(0);
  });

  it("has no break-even without output", () => {
    expect(breakEvenPrice(1, 0)).toBeNull();
  });
});

describe("tuneScore", () => {
  it("prefers tuned KRig over stock at $0.176/kWh (measured 2026-11-30)", () => {
    const perHashDay = coinsPerDay(1, PEARL) * 1.7;
    const tuned = tuneScore(121.63 * TH, 139.4, perHashDay, 0.176);
    const stock = tuneScore(129.34 * TH, 214.1, perHashDay, 0.176);
    expect(tuned).toBeGreaterThan(stock);
  });
});

describe("heatCredit", () => {
  const heating = { offsetFraction: 0.4, months: [11, 12, 1, 2, 3] };
  it("applies in heating months only", () => {
    expect(heatCredit(1, heating, new Date(2026, 10, 30))).toBeCloseTo(0.4);
    expect(heatCredit(1, heating, new Date(2026, 6, 1))).toBe(0);
    expect(heatCredit(1, undefined, new Date(2026, 10, 30))).toBe(0);
  });
});

describe("helpers", () => {
  describe("estimatePayout (pays on CONFIRMED balance only)", () => {
    const base = { threshold: 1, maturationSec: 19_400, coinsPerDay: 1.73 };

    it("is ready once confirmed reaches the threshold, whatever is pending", () => {
      expect(estimatePayout({ ...base, confirmed: 1.02, pending: 0.3 })).toEqual({
        state: "ready",
        hours: 0,
      });
    });

    it("doesn't call it due when only confirmed + pending reaches the threshold (MineDash bug)", () => {
      // Real Kryptex balance 2026-11-30: 0.9107 confirmed + 0.2253 pending.
      const e = estimatePayout({ ...base, confirmed: 0.9106566, pending: 0.2252629 });
      expect(e.state).toBe("maturing");
      // 0.0893 of 0.2253 pending must confirm: 39.7% of 5.39 h ≈ 2.14 h
      expect(e.hours).toBeCloseTo(2.14, 2);
    });

    it("adds mining time plus maturation when pending can't cover it", () => {
      const e = estimatePayout({ ...base, confirmed: 0.2, pending: 0.3 });
      expect(e.state).toBe("earning");
      expect(e.hours).toBeCloseTo((0.5 / 1.73) * 24 + 19_400 / 3600, 6);
    });

    it("is unknown when nothing is mining and pending won't cover it", () => {
      expect(estimatePayout({ ...base, coinsPerDay: 0, confirmed: 0.2, pending: 0 })).toEqual({
        state: "unknown",
        hours: null,
      });
    });
  });

  it("projects the month's kWh", () => {
    const now = new Date(2026, 10, 30, 0, 0, 0); // 24 h left in November
    expect(monthProjectionKwh(100, 1000, now)).toBeCloseTo(124);
  });

  it("formats hashrates", () => {
    expect(formatHashrate(121.6 * TH)).toBe("121.6 TH/s");
    expect(formatHashrate(97.5e18)).toBe("97.5 EH/s");
    expect(formatHashrate(500)).toBe("500.0 H/s");
  });
});
