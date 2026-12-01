/**
 * Persistent records in SQLite (node:sqlite — no native add-ons):
 *   samples — per machine, about once a minute: hashrate (H/s), watts, temp, price, seconds covered
 *   payouts — every pool payout, valued at the price when received (income for taxes)
 *   audit   — every control action: who, what, result
 */
import { DatabaseSync } from "node:sqlite";
import type { HttpGet, PoolAdapter, PriceAdapter } from "@minerdeck/core";

export interface SampleRow {
  machine: string;
  hashrate: number;
  watts: number | null;
  tempC: number | null;
  price: number | null;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS samples (
  ts INTEGER NOT NULL, machine TEXT NOT NULL, hashrate REAL NOT NULL,
  watts REAL, temp_c REAL, price REAL, seconds INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts);
CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY, coin TEXT NOT NULL, ts INTEGER NOT NULL, amount REAL NOT NULL,
  fee REAL NOT NULL DEFAULT 0, price REAL, value REAL, status TEXT, txid TEXT);
CREATE INDEX IF NOT EXISTS payouts_ts ON payouts(ts);
CREATE TABLE IF NOT EXISTS audit (
  ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT, result TEXT);
PRAGMA user_version = 1;
`;

export class Ledger {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- samples
  addSamples(rows: SampleRow[], seconds: number, at = Date.now()): void {
    const ts = Math.floor(at / 1000);
    const stmt = this.db.prepare("INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const r of rows) stmt.run(ts, r.machine, r.hashrate, r.watts, r.tempC, r.price, seconds);
  }

  /** Averages per machine per bucket for history charts. */
  chart(hours: number, bucketMinutes: number, at = Date.now()) {
    const since = Math.floor(at / 1000) - hours * 3600;
    const b = bucketMinutes * 60;
    const rows = this.db
      .prepare(
        `SELECT (ts / ?) * ? AS t, machine, AVG(hashrate) AS hashrate, AVG(watts) AS watts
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
    let symbol: string | null = null;
    try {
      symbol = price.symbol(coin, currency);
    } catch {
      symbol = null;
    }
    const fresh: PayoutRow[] = [];
    for (const p of await pool.payouts(coin, wallet, http)) {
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
    return fresh;
  }

  payouts(limit = 50): PayoutRow[] {
    return this.db
      .prepare(
        "SELECT id, coin, ts AS at, amount, fee, price, value, status, txid FROM payouts ORDER BY ts DESC LIMIT ?",
      )
      .all(limit) as unknown as PayoutRow[];
  }

  /** Received amounts and their value: today, this month, this year, all time (local time). */
  totals(now = new Date()) {
    const starts = {
      today: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      month: new Date(now.getFullYear(), now.getMonth(), 1),
      year: new Date(now.getFullYear(), 0, 1),
      all: new Date(0),
    };
    const q = this.db.prepare(
      "SELECT COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(value), 0) AS value FROM payouts WHERE ts >= ?",
    );
    return Object.fromEntries(
      Object.entries(starts).map(([k, d]) => [
        k,
        q.get(Math.floor(d.getTime() / 1000)) as { amount: number; value: number },
      ]),
    ) as Record<keyof typeof starts, { amount: number; value: number }>;
  }

  /** Tax-friendly CSV: one line per payout, valued when received. */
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
    ).filter((r) => year == null || new Date(r.ts * 1000).getFullYear() === year);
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
        ].join(","),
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
   */
  importMinedash(file: string, coin: string): { payouts: number; samples: number } {
    const src = new DatabaseSync(file, { readOnly: true });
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
      const first = (this.db.prepare("SELECT MIN(ts) AS t FROM samples").get() as { t: number | null }).t;
      const rows = src
        .prepare("SELECT ts, machine, th, watts, temp, price FROM samples WHERE ts < ?")
        .all(first ?? Number.MAX_SAFE_INTEGER) as Array<{
        ts: number;
        machine: string;
        th: number;
        watts: number | null;
        temp: number | null;
        price: number | null;
      }>;
      const ins = this.db.prepare("INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, 60)");
      for (const r of rows) ins.run(r.ts, r.machine, r.th * 1e12, r.watts, r.temp, r.price);
      return { payouts, samples: rows.length };
    } finally {
      src.close();
    }
  }
}
