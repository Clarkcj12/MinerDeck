/**
 * Kryptex pool (pool.kryptex.com). Public JSON API used by their own web app; no key needed.
 * Hashrates come back in H/s, sometimes as strings.
 */
import { z } from "zod";
import type { HttpGet, PoolAdapter, WorkerStats } from "@minerdeck/core";
import { expectShape, num } from "../util.js";

const BASE = "https://pool.kryptex.com";

/** MinerDeck coin id → Kryptex ticker. */
const TICKERS: Record<string, string> = { pearl: "prl" };

function ticker(coin: string): string {
  const t = TICKERS[coin];
  if (!t) throw new Error(`Kryptex adapter doesn't map coin "${coin}" yet`);
  return t;
}

const numeric = z.union([z.number(), z.string()]);

const PoolInfo = z.object({
  net_hashrate: numeric,
  block_time: z.number(),
  block_reward: numeric,
  fee: z.number(),
  height: z.number().optional(),
});
const Balance = z.object({
  confirmed: z.number(),
  unconfirmed: z.number(),
  threshold: z.number(),
  maturation_time: z.number().optional(),
});
const PayoutStats = z.object({ reward: z.object({ week: z.number() }).partial(), paid: z.number() });
const Workers = z.object({
  results: z.array(
    z.object({
      worker: z.string(),
      status: z.string(),
      valid: z.number(),
      stale: z.number(),
      invalid: z.number(),
      last_share: z.number().nullable(),
      avg_hashrate_30m: numeric,
      avg_hashrate_3h: numeric,
      avg_hashrate_24h: numeric,
      agent: z.string().nullable().optional(),
    }),
  ),
});
const Payouts = z.object({
  next: z.string().nullable(),
  results: z.array(
    z.object({
      date: numeric,
      status: z.string(),
      received: numeric,
      fee: numeric.optional(),
      txid: z.string(),
    }),
  ),
});

const enc = encodeURIComponent;

export const kryptex: PoolAdapter = {
  id: "kryptex",
  displayName: "Kryptex Pool",
  coins: Object.keys(TICKERS),

  async network(coin, http) {
    const d = expectShape(
      PoolInfo,
      await http(`${BASE}/${ticker(coin)}/api/v1/pool/info`),
      "Kryptex pool info",
    );
    return {
      coin,
      hashrate: num(d.net_hashrate),
      blockTimeSec: d.block_time,
      blockReward: num(d.block_reward),
      poolFee: d.fee,
      ...(d.height !== undefined ? { height: d.height } : {}),
    };
  },

  async account(coin, wallet, http) {
    const t = ticker(coin);
    const [b, p] = await Promise.all([
      http(`${BASE}/${t}/api/v1/miner/balance/${enc(wallet)}`),
      http(`${BASE}/${t}/api/v1/miner/payouts/${enc(wallet)}/stats`),
    ]);
    const bal = expectShape(Balance, b, "Kryptex balance");
    const stats = expectShape(PayoutStats, p, "Kryptex payout stats");
    return {
      coin,
      confirmed: bal.confirmed,
      unconfirmed: bal.unconfirmed,
      payoutThreshold: bal.threshold,
      ...(bal.maturation_time ? { maturationSec: bal.maturation_time } : {}),
      // Observed, not documented: Kryptex pays in an hourly batch at minute :09 (seen on every
      // payout for several wallets, Nov 2026). Revisit if payouts start landing at other times.
      payoutRun: { everyMinutes: 60, atMinute: 9 },
      ...(stats.reward.week !== undefined ? { rewardLast7d: stats.reward.week } : {}),
      totalPaid: stats.paid,
    };
  },

  async workers(coin, wallet, http): Promise<WorkerStats[]> {
    const d = expectShape(
      Workers,
      await http(`${BASE}/${ticker(coin)}/api/v3/miner/workers/${enc(wallet)}`),
      "Kryptex workers",
    );
    return d.results.map((w) => ({
      name: w.worker,
      online: w.status === "online",
      hashrate30m: num(w.avg_hashrate_30m),
      hashrate3h: num(w.avg_hashrate_3h),
      hashrate24h: num(w.avg_hashrate_24h),
      valid: w.valid,
      stale: w.stale,
      invalid: w.invalid,
      lastShareAt: w.last_share ? new Date(w.last_share) : null,
      ...(w.agent ? { agent: w.agent } : {}),
    }));
  },

  async payouts(coin, wallet, http: HttpGet, opts) {
    const out = [];
    let url: string | null = `${BASE}/${ticker(coin)}/api/v1/miner/payouts/${enc(wallet)}`;
    const sinceMs = opts?.since?.getTime();
    for (let page = 0; url && page < 50; page++) {
      const d: z.infer<typeof Payouts> = expectShape(Payouts, await http(url), "Kryptex payouts");
      let stop = false;
      for (const r of d.results) {
        const at = new Date(num(r.date) * 1000);
        if (opts?.stopAtId?.(r.txid) || (sinceMs !== undefined && at.getTime() < sinceMs)) {
          stop = true;
          break;
        }
        out.push({
          id: r.txid,
          txid: r.txid,
          coin,
          at,
          amount: num(r.received),
          fee: r.fee === undefined ? 0 : num(r.fee),
          status: r.status,
        });
      }
      if (stop) break;
      url = d.next;
    }
    return out;
  },
};
