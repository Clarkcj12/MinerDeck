/**
 * 2Miners public pool API (https://<coin>.2miners.com/api/...). No API key needed.
 */
import { z } from "zod";
import type { HttpGet, PoolAdapter, WorkerStats } from "@minerdeck/core";
import { expectShape, num } from "../util.js";

interface CoinMeta {
  sub: string;
  decimals: number;
  blockTimeSec: number;
  blockReward: number;
  poolFee: number;
  /** True only for ethash-like coins where difficulty / blockTime ≈ network H/s. */
  ethashDiff?: boolean;
}

const COINS: Record<string, CoinMeta> = {
  "ethereum-classic": {
    sub: "etc",
    decimals: 1e9,
    blockTimeSec: 13,
    blockReward: 2.048,
    poolFee: 0.01,
    ethashDiff: true,
  },
  ravencoin: { sub: "rvn", decimals: 1e8, blockTimeSec: 60, blockReward: 1250, poolFee: 0.01 },
  ergo: { sub: "erg", decimals: 1e9, blockTimeSec: 120, blockReward: 12, poolFee: 0.01 },
  kaspa: { sub: "kas", decimals: 1e8, blockTimeSec: 1, blockReward: 65, poolFee: 0.01 },
  zcash: { sub: "zec", decimals: 1e8, blockTimeSec: 75, blockReward: 1.25, poolFee: 0.01 },
  nexa: { sub: "nexa", decimals: 1e2, blockTimeSec: 120, blockReward: 5_000_000, poolFee: 0.01 },
};

function meta(coin: string): CoinMeta {
  const m = COINS[coin];
  if (!m) throw new Error(`2Miners adapter doesn't map coin "${coin}" yet`);
  return m;
}

const numeric = z.union([z.number(), z.string()]);

const StatsResp = z.object({
  nodes: z.array(
    z.object({
      difficulty: numeric,
      height: numeric.optional(),
      avgBlockTime: numeric.optional(),
      networkhashps: numeric.optional(),
    }),
  ),
});

const AccountResp = z.object({
  stats: z.object({
    balance: z.number(),
    immature: z.number().default(0),
    paid: z.number().default(0),
  }),
  config: z.object({ minPayout: z.number() }).optional(),
  "24hreward": z.number().optional(),
  workers: z
    .record(
      z.string(),
      z.object({
        hr: z.number().default(0),
        hr2: z.number().default(0),
        lastBeat: z.number().default(0),
        offline: z.boolean().default(false),
        rhr: z.number().optional(),
      }),
    )
    .optional(),
  payments: z
    .array(
      z.object({
        amount: z.number(),
        timestamp: z.number(),
        tx: z.string(),
        txFee: z.number().optional(),
      }),
    )
    .optional(),
});

const enc = encodeURIComponent;

// Deduplicate concurrent/back-to-back account+workers+payouts calls to the same 2Miners endpoint.
const accountCache = new Map<string, { at: number; promise: Promise<z.infer<typeof AccountResp>> }>();

function fetchAccount(m: CoinMeta, wallet: string, http: HttpGet): Promise<z.infer<typeof AccountResp>> {
  const url = `https://${m.sub}.2miners.com/api/accounts/${enc(wallet)}`;
  const now = Date.now();
  const cached = accountCache.get(url);
  if (cached && now - cached.at < 5_000) return cached.promise;
  const promise = http(url)
    .then((raw) => expectShape(AccountResp, raw, "2Miners account"))
    .catch((err) => {
      accountCache.delete(url);
      throw err;
    });
  accountCache.set(url, { at: now, promise });
  return promise;
}

export const twominers: PoolAdapter = {
  id: "twominers",
  displayName: "2Miners",
  coins: Object.keys(COINS),

  async network(coin, http) {
    const m = meta(coin);
    const d = expectShape(StatsResp, await http(`https://${m.sub}.2miners.com/api/stats`), "2Miners stats");
    const node = d.nodes[0];
    if (!node) throw new Error("2Miners returned no network nodes");
    const blockTimeSec = node.avgBlockTime ? num(node.avgBlockTime) : m.blockTimeSec;
    const hashrate = node.networkhashps
      ? num(node.networkhashps)
      : m.ethashDiff && blockTimeSec > 0
        ? num(node.difficulty) / blockTimeSec
        : 0;
    return {
      coin,
      hashrate,
      blockTimeSec,
      blockReward: m.blockReward,
      poolFee: m.poolFee,
      ...(node.height !== undefined ? { height: num(node.height) } : {}),
    };
  },

  async account(coin, wallet, http) {
    const m = meta(coin);
    const d = await fetchAccount(m, wallet, http);
    return {
      coin,
      confirmed: d.stats.balance / m.decimals,
      unconfirmed: d.stats.immature / m.decimals,
      payoutThreshold: (d.config?.minPayout ?? m.decimals) / m.decimals,
      totalPaid: d.stats.paid / m.decimals,
    };
  },

  async workers(coin, wallet, http): Promise<WorkerStats[]> {
    const m = meta(coin);
    const d = await fetchAccount(m, wallet, http);
    return Object.entries(d.workers ?? {}).map(([name, w]) => ({
      name,
      online: !w.offline,
      hashrate30m: w.hr,
      hashrate3h: w.hr2,
      // 2Miners reports current (30m) and 3h averages only; reuse 3h as fallback for 24h display.
      hashrate24h: w.hr2,
      valid: 0,
      stale: 0,
      invalid: 0,
      lastShareAt: w.lastBeat > 0 ? new Date(w.lastBeat * 1000) : null,
    }));
  },

  async payouts(coin, wallet, http: HttpGet, opts) {
    const m = meta(coin);
    const d = await fetchAccount(m, wallet, http);
    const sinceMs = opts?.since?.getTime();
    const out = [];
    for (const p of d.payments ?? []) {
      const at = new Date(p.timestamp * 1000);
      if (opts?.stopAtId?.(p.tx) || (sinceMs !== undefined && at.getTime() < sinceMs)) break;
      out.push({
        id: p.tx,
        txid: p.tx,
        coin,
        at,
        amount: p.amount / m.decimals,
        fee: (p.txFee ?? 0) / m.decimals,
        status: "FINISHED",
      });
    }
    return out;
  },
};
