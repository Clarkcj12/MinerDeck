/**
 * Persistent records in SQLite (node:sqlite — no native add-ons):
 *   samples — per machine, about once a minute (older rows rolled up hourly): hashrate (H/s),
 *             watts, temp, price, seconds covered, optional expected coins_per_day
 *   payouts — every pool payout, valued at the price when received (income for taxes)
 *   audit   — every control action: who, what, result
 */
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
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

export type CsvFormat = "default" | "koinly" | "cointracker";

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
CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);
`;

const COIN_TICKERS: Record<string, string> = {
  pearl: "PRL",
  bitcoin: "BTC",
  litecoin: "LTC",
  "ethereum-classic": "ETC",
  zcash: "ZEC",
  ravencoin: "RVN",
  ergo: "ERG",
  kaspa: "KAS",
  alephium: "ALPH",
  conflux: "CFX",
  nexa: "NEXA",
  monero: "XMR",
};

function coinTicker(coin: string): string {
  return COIN_TICKERS[coin.toLowerCase()] ?? coin.toUpperCase();
}

function csvCell(v: string): string {
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR) on non-numeric strings.
  const safe = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(?:\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export class Ledger {
  readonly db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(samples)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!cols.has("coins_per_day")) this.db.exec("ALTER TABLE samples ADD COLUMN coins_per_day REAL;");
    this.db.exec("PRAGMA user_version = 3;");
  }

  private stmt(key: string, sql: string): StatementSync {
    let s = this.stmts.get(key);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(key, s);
    }
    return s;
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }

  /** Create a consistent online SQLite snapshot at `destFile` via VACUUM INTO. */
  backupTo(destFile: string): void {
    mkdirSync(path.dirname(destFile), { recursive: true });
    const escaped = destFile.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  // ---------------------------------------------------------------- samples
  addSamples(rows: SampleRow[], seconds: number, at = Date.now()): void {
    if (!rows.length) return;
    const ts = Math.floor(at / 1000);
    const insert = this.stmt(
      "insertSample",
      "INSERT INTO samples (ts, machine, hashrate, watts, temp_c, price, seconds, coins_per_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    if (rows.length === 1) {
      const r = rows[0]!;
      insert.run(ts, r.machine, r.hashrate, r.watts, r.tempC, r.price, seconds, r.coinsPerDay ?? null);
      return;
    }
    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        insert.run(ts, r.machine, r.hashrate, r.watts, r.tempC, r.price, seconds, r.coinsPerDay ?? null);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Duration-weighted averages per machine per bucket for history charts (hashrate, watts, price, coinsPerDay). */
  chart(hours: number, bucketMinutes: number, at = Date.now()) {
    const since = Math.floor(at / 1000) - hours * 3600;
    const b = bucketMinutes * 60;
    const rows = this.stmt(
      "chart",
      `SELECT (ts / ?) * ? AS t, machine,
              SUM(hashrate * seconds) / NULLIF(SUM(seconds), 0) AS hashrate,
              CASE WHEN COUNT(watts) > 0
                THEN SUM(CASE WHEN watts IS NOT NULL THEN watts * seconds ELSE 0 END)
                     / NULLIF(SUM(CASE WHEN watts IS NOT NULL THEN seconds ELSE 0 END), 0)
                ELSE NULL END AS watts,
              CASE WHEN COUNT(price) > 0
                THEN SUM(CASE WHEN price IS NOT NULL THEN price * seconds ELSE 0 END)
                     / NULLIF(SUM(CASE WHEN price IS NOT NULL THEN seconds ELSE 0 END), 0)
                ELSE NULL END AS price,
              CASE WHEN COUNT(coins_per_day) > 0
                THEN SUM(CASE WHEN coins_per_day IS NOT NULL THEN coins_per_day * seconds ELSE 0 END)
                     / NULLIF(SUM(CASE WHEN coins_per_day IS NOT NULL THEN seconds ELSE 0 END), 0)
                ELSE NULL END AS coinsPerDay
       FROM samples WHERE ts >= ? GROUP BY t, machine ORDER BY t`,
    ).all(b, b, since) as Array<{
      t: number;
      machine: string;
      hashrate: number;
      watts: number | null;
      price: number | null;
      coinsPerDay: number | null;
    }>;
    const out: Record<
      string,
      Array<{
        t: number;
        hashrate: number;
        watts: number | null;
        price: number | null;
        coinsPerDay: number | null;
      }>
    > = {};
    for (const r of rows) {
      (out[r.machine] ??= []).push({
        t: r.t,
        hashrate: r.hashrate,
        watts: r.watts,
        price: r.price,
        coinsPerDay: r.coinsPerDay,
      });
    }
    return out;
  }

  /** kWh measured since a time: Σ watts × seconds. */
  energyKwh(sinceMs: number): number {
    const r = this.stmt(
      "energyKwh",
      "SELECT COALESCE(SUM(watts * seconds), 0) AS ws FROM samples WHERE ts >= ? AND watts IS NOT NULL",
    ).get(Math.floor(sinceMs / 1000)) as { ws: number };
    return r.ws / 3600 / 1000;
  }

  /** Measured energy, electricity cost, and winter heating credit since `sinceMs`. */
  energyCostAndHeat(
    sinceMs: number,
    pricePerKwh: number,
    heating?: HeatingOffset,
  ): { kwh: number; powerCost: number; heatCredit: number } {
    const rows = this.stmt(
      "energyCostAndHeat",
      `SELECT CAST(strftime('%m', ts, 'unixepoch', 'localtime') AS INTEGER) AS mo,
              COALESCE(SUM(watts * seconds), 0) AS ws
       FROM samples WHERE ts >= ? AND watts IS NOT NULL GROUP BY mo`,
    ).all(Math.floor(sinceMs / 1000)) as Array<{ mo: number; ws: number }>;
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

  /**
   * Compress per-minute samples older than `keepDays` into hourly rows, preserving energy totals.
   * Only touches (hour, machine) buckets that have > 1 row, so partial hours with 1 rolled row
   * are never rewritten on subsequent runs.
   */
  rollupOldSamples(keepDays = 90, nowMs = Date.now()): number {
    const cutoff = Math.floor(nowMs / 1000) - keepDays * 86_400;
    const dirtyRowCount = (
      this.stmt(
        "rollupDirtyCount",
        `SELECT COALESCE(SUM(cnt), 0) AS n FROM (
           SELECT COUNT(*) AS cnt FROM samples WHERE ts < ? GROUP BY (ts / 3600), machine HAVING COUNT(*) > 1
         )`,
      ).get(cutoff) as { n: number }
    ).n;
    if (dirtyRowCount < 120) return 0;

    const rolled = this.stmt(
      "rollupAgg",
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
       FROM samples
       WHERE ts < ?
       GROUP BY (ts / 3600), machine
       HAVING COUNT(*) > 1`,
    ).all(cutoff) as Array<{
      hr: number;
      machine: string;
      hashrate: number;
      watts: number | null;
      temp_c: number | null;
      price: number | null;
      seconds: number;
      coins_per_day: number | null;
    }>;
    if (!rolled.length) return 0;

    const delBucket = this.stmt(
      "rollupDelBucket",
      "DELETE FROM samples WHERE ts >= ? AND ts < ? AND machine = ?",
    );
    const ins = this.stmt(
      "insertSample",
      "INSERT INTO samples (ts, machine, hashrate, watts, temp_c, price, seconds, coins_per_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );

    this.db.exec("BEGIN");
    try {
      let deleted = 0;
      for (const r of rolled) {
        const end = Math.min(r.hr + 3600, cutoff);
        deleted += Number(delBucket.run(r.hr, end, r.machine).changes);
        ins.run(r.hr, r.machine, r.hashrate, r.watts, r.temp_c, r.price, r.seconds, r.coins_per_day);
      }
      this.db.exec("COMMIT");
      return Math.max(0, deleted - rolled.length);
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---------------------------------------------------------------- payouts
  hasPayout(id: string): boolean {
    return !!this.stmt("hasPayout", "SELECT 1 FROM payouts WHERE id = ?").get(id);
  }

  insertPayout(p: PayoutRow): boolean {
    const r = this.stmt(
      "insertPayout",
      "INSERT OR IGNORE INTO payouts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(p.id, p.coin, p.at, p.amount, p.fee, p.price, p.value, p.status, p.txid);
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
    const missing = this.stmt(
      "missingPrices",
      "SELECT id, ts, amount FROM payouts WHERE coin = ? AND price IS NULL ORDER BY ts DESC LIMIT ?",
    ).all(opts.coin, opts.limit ?? 10) as Array<{ id: string; ts: number; amount: number }>;
    const upd = this.stmt("updatePayoutPrice", "UPDATE payouts SET price = ?, value = ? WHERE id = ?");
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
    return this.stmt(
      "recentPayouts",
      "SELECT id, coin, ts AS at, amount, fee, price, value, status, txid FROM payouts ORDER BY ts DESC LIMIT ?",
    ).all(limit) as unknown as PayoutRow[];
  }

  /**
   * Received amounts and value: today, this month, this year, all time (local time).
   * Collapses energy aggregation across all 4 periods into a single SQLite scan.
   */
  totals(now = new Date(), econ?: { pricePerKwh: number; heating?: HeatingOffset }) {
    const startSec = {
      today: Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000),
      month: Math.floor(new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000),
      year: Math.floor(new Date(now.getFullYear(), 0, 1).getTime() / 1000),
      all: 0,
    };
    const keys = ["today", "month", "year", "all"] as const;
    const q = this.stmt(
      "payoutTotals",
      "SELECT COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(value), 0) AS value, MIN(ts) AS firstPay FROM payouts WHERE ts >= ?",
    );

    if (!econ) {
      return Object.fromEntries(
        keys.map((k) => {
          const base = q.get(startSec[k]) as { amount: number; value: number };
          return [k, { amount: base.amount, value: base.value }];
        }),
      ) as Record<(typeof keys)[number], PeriodTotal>;
    }

    const firstSample = (
      this.stmt("firstSample", "SELECT MIN(ts) AS t FROM samples").get() as { t: number | null }
    ).t;

    // Single scan of samples grouped by local month, computing watt-seconds for all 4 periods at once.
    const energyRows = this.stmt(
      "totalsEnergySingleScan",
      `SELECT CAST(strftime('%m', ts, 'unixepoch', 'localtime') AS INTEGER) AS mo,
              COALESCE(SUM(CASE WHEN ts >= ? THEN watts * seconds ELSE 0 END), 0) AS ws_today,
              COALESCE(SUM(CASE WHEN ts >= ? THEN watts * seconds ELSE 0 END), 0) AS ws_month,
              COALESCE(SUM(CASE WHEN ts >= ? THEN watts * seconds ELSE 0 END), 0) AS ws_year,
              COALESCE(SUM(watts * seconds), 0) AS ws_all
       FROM samples WHERE watts IS NOT NULL GROUP BY mo`,
    ).all(startSec.today, startSec.month, startSec.year) as Array<{
      mo: number;
      ws_today: number;
      ws_month: number;
      ws_year: number;
      ws_all: number;
    }>;

    const heatMonths = new Set(econ.heating?.months ?? []);
    const frac = econ.heating && econ.heating.offsetFraction > 0 ? econ.heating.offsetFraction : 0;
    const acc = {
      today: { kwh: 0, heatKwh: 0 },
      month: { kwh: 0, heatKwh: 0 },
      year: { kwh: 0, heatKwh: 0 },
      all: { kwh: 0, heatKwh: 0 },
    };
    for (const r of energyRows) {
      const isHeat = frac > 0 && heatMonths.has(r.mo);
      const add = (k: (typeof keys)[number], ws: number) => {
        const mKwh = ws / 3_600_000;
        acc[k].kwh += mKwh;
        if (isHeat) acc[k].heatKwh += mKwh;
      };
      add("today", r.ws_today);
      add("month", r.ws_month);
      add("year", r.ws_year);
      add("all", r.ws_all);
    }

    return Object.fromEntries(
      keys.map((k) => {
        const sinceSec = startSec[k];
        const base = q.get(sinceSec) as { amount: number; value: number; firstPay: number | null };
        const kwh = acc[k].kwh;
        const powerCost = kwh * econ.pricePerKwh;
        const heatCredit = acc[k].heatKwh * econ.pricePerKwh * frac;
        const refStart = (k === "all" || k === "year") && base.firstPay != null ? base.firstPay : sinceSec;
        const complete = firstSample != null && firstSample <= refStart + 3600;
        const entry: PeriodTotal = {
          amount: base.amount,
          value: base.value,
          kwh: Math.round(kwh * 100) / 100,
          powerCost: Math.round(powerCost * 100) / 100,
          heatCredit: Math.round(heatCredit * 100) / 100,
          powerComplete: complete,
          netProfit: complete ? Math.round((base.value - powerCost) * 100) / 100 : null,
          netProfitWithHeat: complete ? Math.round((base.value - powerCost + heatCredit) * 100) / 100 : null,
        };
        return [k, entry];
      }),
    ) as Record<(typeof keys)[number], PeriodTotal>;
  }

  /** Compare actual received payouts vs expected coins over the exact overlapping sample window. */
  poolAudit(days = 7, fallbackCoinsPerHashDay = 0, nowMs = Date.now()): PoolAudit {
    const nowSec = Math.floor(nowMs / 1000);
    const since = nowSec - days * 86_400;
    const smp = this.stmt(
      "poolAuditSamples",
      `SELECT
         MIN(ts) AS first_ts,
         COALESCE(SUM((CASE WHEN coins_per_day IS NOT NULL THEN coins_per_day ELSE hashrate * ? END) * seconds), 0) / 86400.0 AS expected,
         COALESCE(SUM(CASE WHEN coins_per_day IS NOT NULL THEN seconds ELSE 0 END), 0) AS exact_sec,
         COALESCE(SUM(seconds), 0) AS total_sec,
         COUNT(DISTINCT ts / 60) AS distinct_min
       FROM samples WHERE ts >= ?`,
    ).get(fallbackCoinsPerHashDay, since) as {
      first_ts: number | null;
      expected: number;
      exact_sec: number;
      total_sec: number;
      distinct_min: number;
    };
    const effSince = smp.first_ts != null ? Math.max(since, smp.first_ts) : nowSec;
    const pay = this.stmt(
      "poolAuditPayouts",
      "SELECT COALESCE(SUM(amount), 0) AS actual, COUNT(*) AS cnt FROM payouts WHERE ts >= ?",
    ).get(effSince) as { actual: number; cnt: number };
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

  /**
   * Tax-friendly CSV: one line per payout, valued when received. Filters by UTC year.
   * Supports "default", "koinly", and "cointracker" export layouts.
   */
  payoutsCsv(currency: string, year?: number, format: CsvFormat = "default"): string {
    const rows = (
      this.stmt("allPayouts", "SELECT * FROM payouts ORDER BY ts").all() as Array<{
        id: string;
        coin: string;
        ts: number;
        amount: number;
        fee: number;
        price: number | null;
        value: number | null;
        txid: string | null;
      }>
    ).filter((r) => year == null || new Date(r.ts * 1000).getUTCFullYear() === year);

    const curUpper = currency.toUpperCase();
    const curLower = currency.toLowerCase();

    if (format === "koinly") {
      const lines = [
        [
          "Date",
          "Sent Amount",
          "Sent Currency",
          "Received Amount",
          "Received Currency",
          "Fee Amount",
          "Fee Currency",
          "Net Worth Amount",
          "Net Worth Currency",
          "Label",
          "Description",
          "TxHash",
        ].join(","),
      ];
      for (const r of rows) {
        const dt = new Date(r.ts * 1000)
          .toISOString()
          .replace("T", " ")
          .replace(/\.\d{3}Z$/, " UTC");
        const coin = coinTicker(r.coin);
        lines.push(
          [
            dt,
            "",
            "",
            r.amount.toFixed(8),
            coin,
            r.fee > 0 ? r.fee.toFixed(8) : "",
            r.fee > 0 ? coin : "",
            r.value == null ? "" : r.value.toFixed(2),
            r.value == null ? "" : curUpper,
            "mining",
            "MinerDeck pool payout",
            r.txid ?? r.id,
          ]
            .map(csvCell)
            .join(","),
        );
      }
      return lines.join("\n") + "\n";
    }

    if (format === "cointracker") {
      const lines = [
        [
          "Date",
          "Received Quantity",
          "Received Currency",
          "Sent Quantity",
          "Sent Currency",
          "Fee Amount",
          "Fee Currency",
          "Tag",
        ].join(","),
      ];
      for (const r of rows) {
        const d = new Date(r.ts * 1000);
        const pad = (n: number) => String(n).padStart(2, "0");
        const dt = `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
        const coin = coinTicker(r.coin);
        lines.push(
          [
            dt,
            r.amount.toFixed(8),
            coin,
            "",
            "",
            r.fee > 0 ? r.fee.toFixed(8) : "",
            r.fee > 0 ? coin : "",
            "mined",
          ]
            .map(csvCell)
            .join(","),
        );
      }
      return lines.join("\n") + "\n";
    }

    const lines = [
      [
        "date_utc",
        "asset",
        "amount",
        `${curLower}_price_at_receipt`,
        `${curLower}_value`,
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
    this.stmt("insertAudit", "INSERT INTO audit VALUES (?, ?, ?, ?, ?)").run(
      Math.floor(at / 1000),
      actor,
      action,
      detail,
      result,
    );
  }

  recentAudit(limit = 50) {
    return this.stmt("recentAudit", "SELECT * FROM audit ORDER BY ts DESC LIMIT ?").all(limit) as Array<{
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
   * Wrapped in a single transaction for atomicity and high throughput.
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
      const srcPayouts = src
        .prepare("SELECT txid, ts, amount, fee, price_usd, value_usd, status FROM payouts")
        .all() as Array<{
        txid: string;
        ts: number;
        amount: number;
        fee: number | null;
        price_usd: number | null;
        value_usd: number | null;
        status: string | null;
      }>;
      const srcCols = new Set(
        (src.prepare("PRAGMA table_info(samples)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      const secExpr = srcCols.has("seconds") ? "COALESCE(seconds, 60)" : "60";
      const prlExpr = srcCols.has("prl_day") ? "prl_day" : "NULL";
      const first = (
        this.stmt("firstSample", "SELECT MIN(ts) AS t FROM samples").get() as { t: number | null }
      ).t;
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

      const ins = this.stmt(
        "insertSample",
        "INSERT INTO samples (ts, machine, hashrate, watts, temp_c, price, seconds, coins_per_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let payouts = 0;
      this.db.exec("BEGIN");
      try {
        for (const p of srcPayouts) {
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
        for (const r of rows) {
          ins.run(r.ts, r.machine, r.th * 1e12, r.watts, r.temp, r.price, r.seconds, r.prl_day);
        }
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      return { payouts, samples: rows.length };
    } finally {
      src.close();
    }
  }
}
