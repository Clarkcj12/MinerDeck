/**
 * Persistent records in SQLite (node:sqlite — no native add-ons):
 *   samples — per machine, about once a minute (older rows rolled up hourly): hashrate (H/s),
 *             watts, temp, price, seconds covered, optional expected coins_per_day
 *   payouts — every pool payout, valued at the price when received (income for taxes)
 *   audit   — every control action: who, what, result
 */
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HeatingOffset, HttpGet, PoolAdapter, PriceAdapter } from "@minerdeck/core";

export interface SampleRow {
  machine: string;
  hashrate: number;
  watts: number | null;
  tempC: number | null;
  price: number | null;
  coinsPerDay?: number | null;
}

export interface PayoutRow {
  id: string;
  coin: string;
  at: number; // unix seconds
  amount: number;
  fee: number;
  price: number | null;
  value: number | null;
  status: string;
  txid: string | null;
}

export interface PeriodTotal {
  amount: number;
  value: number;
  kwh?: number;
  powerCost?: number;
  heatCredit?: number;
  powerComplete?: boolean;
  netProfit?: number | null;
  netProfitWithHeat?: number | null;
}

export interface PoolAudit {
  days: number;
  spanDays: number;
  actualCoins: number;
  expectedCoins: number;
  payoutCount: number;
  coverageHours: number;
  coveragePct: number;
  pct: number | null;
  exact: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS samples (
  ts INTEGER NOT NULL, machine TEXT NOT NULL, hashrate REAL NOT NULL,
  watts REAL, temp_c REAL, price REAL, seconds INTEGER NOT NULL, coins_per_day REAL);
CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts);
CREATE INDEX IF NOT EXISTS samples_ts_machine ON samples(ts, machine);
CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY, coin TEXT NOT NULL, ts INTEGER NOT NULL, amount REAL NOT NULL,
  fee REAL NOT NULL DEFAULT 0, price REAL, value REAL, status TEXT, txid TEXT);
CREATE INDEX IF NOT EXISTS payouts_ts ON payouts(ts);
CREATE TABLE IF NOT EXISTS audit (
  ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT, result TEXT);
`;

function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export class Ledger {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(samples)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!cols.has("coins_per_day")) this.db.exec("ALTER TABLE samples ADD COLUMN coins_per_day REAL;");
    this.db.exec("PRAGMA user_version = 2;");
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- samples
  addSamples(rows: SampleRow[], seconds: number, at = Date.now()): void {
    const ts = Math.floor(at / 1000);
    const stmt = this.db.prepare(
      "INSERT INTO samples (ts, machine, hashrate, watts, temp_c, price, seconds, coins_per_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of rows) {
      stmt.run(ts, r.machine, r.hashrate, r.watts, r.tempC, r.price, seconds, r.coinsPerDay ?? null);
    }
  }

  /** Duration-weighted averages per machine per bucket for history charts. */
  chart(hours: number, bucketMinutes: number, at = Date.now()) {
    const since = Math.floor(at / 1000) - hours * 3600;
    const b = bucketMinutes * 60;
    const rows = this.db
      .prepare(
        `SELECT (ts / ?) * ? AS t, machine,
                SUM(hashrate * seconds) / NULLIF(SUM(seconds), 0) AS hashrate,
                CASE WHEN COUNT(watts) > 0
                  THEN SUM(CASE WHEN watts IS NOT NULL THEN watts * seconds ELSE 0 END)
                       / NULLIF(SUM(CASE WHEN watts IS NOT NULL THEN seconds ELSE 0 END), 0)
                  ELSE NULL END AS watts
         FROM samples WHERE ts >= ? GROUP BY t, machine ORDER BY t`,
      )
      .all(b, b, since) as Array<{ t: number; machine: string; hashrate: number; watts: number | null }>;
    const out: Record<string, Array<{ t: number; hashrate: number; watts: number | null }>> = {};
    for (const r of rows) (out[r.machine] ??= []).push({ t: r.t, hashrate: r.hashrate, watts: r.watts });
    return out;
  }

  /** kWh measured since a time: Σ watts × seconds. */
  energyKwh(sinceMs: number): number {
    const r = this.db
      .prepare(
        "SELECT COALESCE(SUM(watts * seconds), 0) AS ws FROM samples WHERE ts >= ? AND watts IS NOT NULL",
      )
      .get(Math.floor(sinceMs / 1000)) as { ws: number };
    return r.ws / 3600 / 1000;
  }

  /** Measured energy, electricity cost, and winter heating credit since `sinceMs`. */
  energyCostAndHeat(
    sinceMs: number,
    pricePerKwh: number,
    heating?: HeatingOffset,
  ): { kwh: number; powerCost: number; heatCredit: number } {
    const rows = this.db
      .prepare(
        `SELECT CAST(strftime('%m', ts, 'unixepoch', 'localtime') AS INTEGER) AS mo,
                COALESCE(SUM(watts * seconds), 0) AS ws
         FROM samples WHERE ts >= ? AND watts IS NOT NULL GROUP BY mo`,
      )
      .all(Math.floor(sinceMs / 1000)) as Array<{ mo: number; ws: number }>;
    const months = new Set(heating?.months ?? []);
    const frac = heating && heating.offsetFraction > 0 ? heating.offsetFraction : 0;
    let kwh = 0;
    let heatKwh = 0;
    for (const r of rows) {
      const mKwh = r.ws / 3_600_000;
      kwh += mKwh;
      if (frac > 0 && months.has(r.mo)) heatKwh += mKwh;
    }
    const powerCost = kwh * pricePerKwh;
    const heatCredit = heatKwh * pricePerKwh * frac;
    return { kwh, powerCost, heatCredit };
  }

  /** Compress per-minute samples older than `keepDays` into hourly rows, preserving energy totals. */
  rollupOldSamples(keepDays = 90, nowMs = Date.now()): number {
    const cutoff = Math.floor(nowMs / 1000) - keepDays * 86_400;
    const count = (
      this.db.prepare("SELECT COUNT(*) AS n FROM samples WHERE ts < ? AND seconds < 3600").get(cutoff) as {
        n: number;
      }
    ).n;
    if (count < 120) return 0;
    const rolled = this.db
      .prepare(
        `SELECT (ts / 3600) * 3600 AS hr, machine,
                SUM(hashrate * seconds) / NULLIF(SUM(seconds), 0) AS hashrate,
                CASE WHEN COUNT(watts) > 0
                  THEN SUM(CASE WHEN watts IS NOT NULL THEN watts * seconds ELSE 0 END)
                       / NULLIF(SUM(CASE WHEN watts IS NOT NULL THEN seconds ELSE 0 END), 0)
                  ELSE NULL END AS watts,
                AVG(temp_c) AS temp_c,
                AVG(price) AS price,
                SUM(seconds) AS seconds,
                CASE WHEN COUNT(coins_per_day) > 0
                  THEN SUM(CASE WHEN coins_per_day IS NOT NULL THEN coins_per_day * seconds ELSE 0 END)
                       / NULLIF(SUM(CASE WHEN coins_per_day IS NOT NULL THEN seconds ELSE 0 END), 0)
                  ELSE NULL END AS coins_per_day
         FROM samples WHERE ts < ? GROUP BY hr, machine`,
      )
      .all(cutoff) as Array<{
      hr: number;
      machine: string;
      hashrate: number;
      watts: number | null;
      temp_c: number | null;
      price: number | null;
      seconds: number;
      coins_per_day: number | null;
    }>;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM samples WHERE ts < ?").run(cutoff);
      const ins = this.db.prepare(
        "INSERT INTO samples (ts, machine, hashrate, watts, temp_c, price, seconds, coins_per_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of rolled) {
        ins.run(r.hr, r.machine, r.hashrate, r.watts, r.temp_c, r.price, r.seconds, r.coins_per_day);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return count - rolled.length;
  }

  // ---------------------------------------------------------------- payouts
  hasPayout(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM payouts WHERE id = ?").get(id);
  }

  insertPayout(p: PayoutRow): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO payouts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(p.id, p.coin, p.at, p.amount, p.fee, p.price, p.value, p.status, p.txid);
    return Number(r.changes) > 0;
  }

  /** Retry pricing any historical payouts where the price API failed transiently. */
  async backfillMissingPrices(opts: {
    price: PriceAdapter;
    coin: string;
    currency: string;
    http: HttpGet;
    limit?: number;
  }): Promise<number> {
    let symbol: string | null;
    try {
      symbol = opts.price.symbol(opts.coin, opts.currency);
    } catch {
      return 0;
    }
    if (!symbol) return 0;
    const missing = this.db
      .prepare("SELECT id, ts, amount FROM payouts WHERE coin = ? AND price IS NULL ORDER BY ts DESC LIMIT ?")
      .all(opts.coin, opts.limit ?? 10) as Array<{ id: string; ts: number; amount: number }>;
    const upd = this.db.prepare("UPDATE payouts SET price = ?, value = ? WHERE id = ?");
    let fixed = 0;
    for (const r of missing) {
      const px = await opts.price.closeAt(symbol, new Date(r.ts * 1000), opts.http).catch(() => null);
      if (px != null) {
        upd.run(px, Math.round(r.amount * px * 1e6) / 1e6, r.id);
        fixed++;
      }
    }
    return fixed;
  }

  /** Fetch payouts from the pool, value new ones at the price then. Returns the new rows. */
  async syncPayouts(opts: {
    pool: PoolAdapter;
    price: PriceAdapter;
    coin: string;
    wallet: string;
    currency: string;
    http: HttpGet;
  }): Promise<PayoutRow[]> {
    const { pool, price, coin, wallet, currency, http } = opts;
    let symbol: string | null;
    try {
      symbol = price.symbol(coin, currency);
    } catch {
      symbol = null;
    }
    const fresh: PayoutRow[] = [];
    const list = await pool.payouts(coin, wallet, http, { stopAtId: (id) => this.hasPayout(id) });
    for (const p of list) {
      if (this.hasPayout(p.id)) continue;
      const px = symbol ? await price.closeAt(symbol, p.at, http).catch(() => null) : null;
      const row: PayoutRow = {
        id: p.id,
        coin,
        at: Math.floor(p.at.getTime() / 1000),
        amount: p.amount,
        fee: p.fee,
        price: px,
        value: px == null ? null : Math.round(p.amount * px * 1e6) / 1e6,
        status: p.status,
        txid: p.txid ?? null,
      };
      if (this.insertPayout(row)) fresh.push(row);
    }
    await this.backfillMissingPrices({ price, coin, currency, http });
    return fresh;
  }

  payouts(limit = 50): PayoutRow[] {
    return this.db
      .prepare(
        "SELECT id, coin, ts AS at, amount, fee, price, value, status, txid FROM payouts ORDER BY ts DESC LIMIT ?",
      )
      .all(limit) as unknown as PayoutRow[];
  }

  /**
   * Received amounts and value: today, this month, this year, all time (local time).
   * Pass `econ` to also compute measured power cost, winter heating credit, and realized net P&L
   * (only reporting netProfit when power samples cover the full period).
   */
  totals(now = new Date(), econ?: { pricePerKwh: number; heating?: HeatingOffset }) {
    const starts = {
      today: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      month: new Date(now.getFullYear(), now.getMonth(), 1),
      year: new Date(now.getFullYear(), 0, 1),
      all: new Date(0),
    };
    const firstSample = (this.db.prepare("SELECT MIN(ts) AS t FROM samples").get() as { t: number | null }).t;
    const q = this.db.prepare(
      "SELECT COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(value), 0) AS value, MIN(ts) AS firstPay FROM payouts WHERE ts >= ?",
    );
    return Object.fromEntries(
      Object.entries(starts).map(([k, d]) => {
        const sinceSec = Math.floor(d.getTime() / 1000);
        const base = q.get(sinceSec) as { amount: number; value: number; firstPay: number | null };
        if (!econ) return [k, { amount: base.amount, value: base.value }];
        const e = this.energyCostAndHeat(d.getTime(), econ.pricePerKwh, econ.heating);
        const refStart = (k === "all" || k === "year") && base.firstPay != null ? base.firstPay : sinceSec;
        const complete = firstSample != null && firstSample <= refStart + 3600;
        const entry: PeriodTotal = {
          amount: base.amount,
          value: base.value,
          kwh: Math.round(e.kwh * 100) / 100,
          powerCost: Math.round(e.powerCost * 100) / 100,
          heatCredit: Math.round(e.heatCredit * 100) / 100,
          powerComplete: complete,
          netProfit: complete ? Math.round((base.value - e.powerCost) * 100) / 100 : null,
          netProfitWithHeat: complete
            ? Math.round((base.value - e.powerCost + e.heatCredit) * 100) / 100
            : null,
        };
        return [k, entry];
      }),
    ) as Record<keyof typeof starts, PeriodTotal>;
  }

  /** Compare actual received payouts vs expected coins over the exact overlapping sample window. */
  poolAudit(days = 7, fallbackCoinsPerHashDay = 0, nowMs = Date.now()): PoolAudit {
    const nowSec = Math.floor(nowMs / 1000);
    const since = nowSec - days * 86_400;
    const smp = this.db
      .prepare(
        `SELECT
           MIN(ts) AS first_ts,
           COALESCE(SUM((CASE WHEN coins_per_day IS NOT NULL THEN coins_per_day ELSE hashrate * ? END) * seconds), 0) / 86400.0 AS expected,
           COALESCE(SUM(CASE WHEN coins_per_day IS NOT NULL THEN seconds ELSE 0 END), 0) AS exact_sec,
           COALESCE(SUM(seconds), 0) AS total_sec,
           COUNT(DISTINCT ts / 60) AS distinct_min
         FROM samples WHERE ts >= ?`,
      )
      .get(fallbackCoinsPerHashDay, since) as {
      first_ts: number | null;
      expected: number;
      exact_sec: number;
      total_sec: number;
      distinct_min: number;
    };
    const effSince = smp.first_ts != null ? Math.max(since, smp.first_ts) : nowSec;
    const pay = this.db
      .prepare("SELECT COALESCE(SUM(amount), 0) AS actual, COUNT(*) AS cnt FROM payouts WHERE ts >= ?")
      .get(effSince) as { actual: number; cnt: number };
    const spanH = smp.first_ts != null ? Math.max(0, (nowSec - effSince) / 3600) : 0;
    const coverageHours = Math.round((smp.distinct_min / 60) * 10) / 10;
    const coverageRatio = spanH > 0 ? smp.distinct_min / 60 / spanH : 0;
    // Require >= 72h span and >= 80% coverage so discrete payout chunks & offline gaps don't skew %
    const ready = smp.expected > 0 && spanH >= 72 && coverageRatio >= 0.8;
    const pct = ready ? Math.round((pay.actual / smp.expected) * 1000) / 10 : null;
    return {
      days,
      spanDays: Math.round((spanH / 24) * 10) / 10,
      actualCoins: Math.round(pay.actual * 1e6) / 1e6,
      expectedCoins: Math.round(smp.expected * 1e6) / 1e6,
      payoutCount: pay.cnt,
      coverageHours,
      coveragePct: Math.round(Math.min(100, coverageRatio * 100)),
      pct,
      exact: smp.total_sec > 0 && smp.exact_sec >= smp.total_sec * 0.8,
    };
  }

  /** Tax-friendly CSV: one line per payout, valued when received. Filters by UTC year matching date_utc. */
  payoutsCsv(currency: string, year?: number): string {
    const rows = (
      this.db.prepare("SELECT * FROM payouts ORDER BY ts").all() as Array<{
        id: string;
        coin: string;
        ts: number;
        amount: number;
        price: number | null;
        value: number | null;
        txid: string | null;
      }>
    ).filter((r) => year == null || new Date(r.ts * 1000).getUTCFullYear() === year);
    const cur = currency.toLowerCase();
    const lines = [
      [
        "date_utc",
        "asset",
        "amount",
        `${cur}_price_at_receipt`,
        `${cur}_value`,
        "type",
        "source",
        "txid",
      ].join(","),
    ];
    for (const r of rows) {
      lines.push(
        [
          new Date(r.ts * 1000)
            .toISOString()
            .replace("T", " ")
            .replace(/\.\d{3}Z$/, ""),
          r.coin.toUpperCase(),
          r.amount.toFixed(8),
          r.price == null ? "" : r.price.toFixed(6),
          r.value == null ? "" : r.value.toFixed(2),
          "mining income",
          "pool payout",
          r.txid ?? r.id,
        ]
          .map(csvCell)
          .join(","),
      );
    }
    return lines.join("\n") + "\n";
  }

  // ---------------------------------------------------------------- audit
  audit(actor: string, action: string, detail: string, result: string, at = Date.now()): void {
    this.db
      .prepare("INSERT INTO audit VALUES (?, ?, ?, ?, ?)")
      .run(Math.floor(at / 1000), actor, action, detail, result);
  }

  recentAudit(limit = 50) {
    return this.db.prepare("SELECT * FROM audit ORDER BY ts DESC LIMIT ?").all(limit) as Array<{
      ts: number;
      actor: string;
      action: string;
      detail: string;
      result: string;
    }>;
  }

  // ---------------------------------------------------------------- import
  /**
   * Import history from the MineDash prototype's SQLite file (samples in TH/s, payouts with
   * USD values). Safe to run twice: payouts are keyed by txid, samples only before our first.
   * Supports both original and upgraded MineDash schemas (seconds & prl_day columns).
   */
  importMinedash(file: string, coin: string): { payouts: number; samples: number } {
    if (!existsSync(file)) throw new Error(`MineDash database not found: ${file}`);
    let src: DatabaseSync;
    try {
      src = new DatabaseSync(file, { readOnly: true });
    } catch {
      // Live WAL-mode SQLite DBs on Windows can reject readOnly when -shm needs opening.
      src = new DatabaseSync(file);
      src.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
    }
    try {
      let payouts = 0;
      for (const p of src
        .prepare("SELECT txid, ts, amount, fee, price_usd, value_usd, status FROM payouts")
        .all() as Array<{
        txid: string;
        ts: number;
        amount: number;
        fee: number | null;
        price_usd: number | null;
        value_usd: number | null;
        status: string | null;
      }>) {
        if (
          this.insertPayout({
            id: p.txid,
            coin,
            at: p.ts,
            amount: p.amount,
            fee: p.fee ?? 0,
            price: p.price_usd,
            value: p.value_usd,
            status: p.status ?? "FINISHED",
            txid: p.txid,
          })
        )
          payouts++;
      }
      const srcCols = new Set(
        (src.prepare("PRAGMA table_info(samples)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      const secExpr = srcCols.has("seconds") ? "COALESCE(seconds, 60)" : "60";
      const prlExpr = srcCols.has("prl_day") ? "prl_day" : "NULL";
      const first = (this.db.prepare("SELECT MIN(ts) AS t FROM samples").get() as { t: number | null }).t;
      const rows = src
        .prepare(
          `SELECT ts, machine, th, watts, temp, price, ${secExpr} AS seconds, ${prlExpr} AS prl_day
           FROM samples WHERE ts < ?`,
        )
        .all(first ?? Number.MAX_SAFE_INTEGER) as Array<{
        ts: number;
        machine: string;
        th: number;
        watts: number | null;
        temp: number | null;
        price: number | null;
        seconds: number;
        prl_day: number | null;
      }>;
      const ins = this.db.prepare(
        "INSERT INTO samples (ts, machine, hashrate, watts, temp_c, price, seconds, coins_per_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of rows) {
        ins.run(r.ts, r.machine, r.th * 1e12, r.watts, r.temp, r.price, r.seconds, r.prl_day);
      }
      return { payouts, samples: rows.length };
    } finally {
      src.close();
    }
  }
}
