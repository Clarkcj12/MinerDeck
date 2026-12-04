import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PoolAdapter, PriceAdapter } from "@minerdeck/core";
import { Ledger } from "../src/ledger.js";
import { TH } from "./helpers.js";

let dir: string;
let ledger: Ledger;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "minerdeck-ledger-"));
  ledger = new Ledger(path.join(dir, "minerdeck.db"));
});
afterEach(async () => {
  ledger.close();
  await rm(dir, { recursive: true, force: true });
});

const pool = (n: number): PoolAdapter => ({
  id: "kryptex",
  displayName: "Kryptex",
  coins: ["pearl"],
  network: async () => {
    throw new Error("unused");
  },
  account: async () => {
    throw new Error("unused");
  },
  workers: async () => [],
  payouts: async () =>
    Array.from({ length: n }, (_, i) => ({
      id: `tx${i}`,
      txid: `tx${i}`,
      coin: "pearl",
      at: new Date(Date.UTC(2026, 10, 27 + i, 10, 9)),
      amount: 1.0 + i / 100,
      fee: 0,
      status: "FINISHED",
    })),
});

const price: PriceAdapter = {
  id: "coinbase",
  displayName: "Coinbase",
  symbol: () => "PEARL-USD",
  spot: async () => {
    throw new Error("unused");
  },
  closeAt: async () => 1.7,
};

const sync = (n: number) =>
  ledger.syncPayouts({
    pool: pool(n),
    price,
    coin: "pearl",
    wallet: "w",
    currency: "USD",
    http: async () => ({}),
  });

describe("Ledger", () => {
  it("values new payouts at the price when received, once", async () => {
    expect(await sync(2)).toHaveLength(2);
    expect(await sync(3)).toHaveLength(1); // only the new one
    const p = ledger.payouts();
    expect(p).toHaveLength(3);
    expect(p.at(-1)?.value).toBeCloseTo(1.7, 6);
  });

  it("totals by period and exports a tax CSV", async () => {
    await sync(3);
    const t = ledger.totals(new Date(2026, 10, 30));
    expect(t.all.amount).toBeCloseTo(3.03, 6);
    expect(t.month.value).toBeCloseTo(3.03 * 1.7, 4);
    const csv = ledger.payoutsCsv("USD", 2026).trim().split("\n");
    expect(csv[0]).toBe("date_utc,asset,amount,usd_price_at_receipt,usd_value,type,source,txid");
    expect(csv).toHaveLength(4);
    expect(csv[1]).toMatch(/^2026-11-27 10:09:00,PEARL,1\.00000000,1\.700000,1\.70,mining income/);
    expect(ledger.payoutsCsv("USD", 2025).trim().split("\n")).toHaveLength(1);
  });

  it("measures energy from samples and charts per machine", () => {
    const t0 = Date.UTC(2026, 10, 30, 12, 0);
    for (let i = 0; i < 60; i++) {
      ledger.addSamples(
        [
          { machine: "desktop", hashrate: 121.6 * TH, watts: 139.4, tempC: 58, price: 1.7 },
          { machine: "laptop", hashrate: 60 * TH, watts: null, tempC: 65, price: 1.7 },
        ],
        60,
        t0 + i * 60_000,
      );
    }
    expect(ledger.energyKwh(t0)).toBeCloseTo(0.1394, 4); // 139.4 W for one hour; unknown watts ignored
    const c = ledger.chart(2, 30, t0 + 3_600_000);
    expect(Object.keys(c).sort()).toEqual(["desktop", "laptop"]);
    expect(c.desktop![0]!.hashrate).toBeCloseTo(121.6 * TH, -6);
  });

  it("auto-creates missing parent directories when opening a new database", () => {
    const nested = new Ledger(path.join(dir, "nested", "subdir", "minerdeck.db"));
    try {
      expect(nested.payouts()).toEqual([]);
    } finally {
      nested.close();
    }
  });

  it("keeps an audit trail", () => {
    ledger.audit("local", "start", "profile tuned", "ok");
    expect(ledger.recentAudit()[0]).toMatchObject({ actor: "local", action: "start", result: "ok" });
  });

  it("imports MineDash history, idempotently, converting TH/s to H/s", () => {
    const src = path.join(dir, "minedash.db");
    const m = new DatabaseSync(src);
    m.exec(`CREATE TABLE samples (ts INTEGER, machine TEXT, th REAL, watts REAL, temp INTEGER, price REAL);
            CREATE TABLE payouts (txid TEXT PRIMARY KEY, ts INTEGER, amount REAL, fee REAL,
              price_usd REAL, value_usd REAL, status TEXT);
            INSERT INTO samples VALUES (1796000000, 'pc', 121.5, 139, 58, 1.7);
            INSERT INTO payouts VALUES ('abc', 1795980000, 1.015, 0, 1.70, 1.73, 'FINISHED');`);
    m.close();
    expect(ledger.importMinedash(src, "pearl")).toEqual({ payouts: 1, samples: 1 });
    expect(ledger.importMinedash(src, "pearl").payouts).toBe(0);
    expect(ledger.payouts()[0]).toMatchObject({ id: "abc", amount: 1.015, value: 1.73 });
    expect(ledger.chart(24 * 365, 60, 1796000000 * 1000 + 1000).pc![0]!.hashrate).toBeCloseTo(121.5e12, -6);
  });

  it("rolls up old samples without changing energy, backfills missing prices, and computes net P&L + audit", async () => {
    const nowMs = Date.UTC(2026, 10, 30, 18, 0);
    const oldStart = nowMs - 100 * 86_400_000;
    for (let i = 0; i < 120; i++) {
      ledger.addSamples(
        [{ machine: "desktop", hashrate: 100 * TH, watts: 200, tempC: 60, price: 1.7, coinsPerDay: 1.2 }],
        60,
        oldStart + i * 60_000,
      );
    }
    const before = ledger.energyKwh(0);
    expect(ledger.rollupOldSamples(90, nowMs)).toBe(118);
    expect(ledger.energyKwh(0)).toBeCloseTo(before, 6);

    // Recent 13h of samples + payout for net P&L and poolAudit
    for (let h = 1; h <= 13; h++) {
      ledger.addSamples(
        [{ machine: "desktop", hashrate: 100 * TH, watts: 200, tempC: 60, price: 2.0, coinsPerDay: 2.4 }],
        3600,
        nowMs - h * 3_600_000,
      );
    }
    ledger.insertPayout({
      id: "unpriced",
      coin: "pearl",
      at: Math.floor((nowMs - 3_600_000) / 1000),
      amount: 1.3,
      fee: 0,
      price: null,
      value: null,
      status: "FINISHED",
      txid: "unpriced",
    });
    expect(
      await ledger.backfillMissingPrices({
        price,
        coin: "pearl",
        currency: "USD",
        http: async () => ({}),
      }),
    ).toBe(1);
    expect(ledger.payouts()[0]?.price).toBe(1.7);

    const t = ledger.totals(new Date(nowMs), {
      pricePerKwh: 0.2,
      heating: { offsetFraction: 0.4, months: [11] },
    });
    expect(t.month.powerCost).toBeGreaterThan(0);
    expect(t.month.heatCredit).toBeGreaterThan(0);
    expect(t.month.netProfitWithHeat).toBeCloseTo(
      t.month.value - t.month.powerCost! + t.month.heatCredit!,
      1,
    );

    const audit = ledger.poolAudit(7, 0, nowMs);
    expect(audit.actualCoins).toBeCloseTo(1.3, 4);
    expect(audit.expectedCoins).toBeCloseTo(1.3, 4);
    expect(audit.exact).toBe(true);
    // Only 13h of samples (< 72h minimum) -> pct stays null instead of showing noisy/skewed numbers
    expect(audit.pct).toBeNull();
  });
});
