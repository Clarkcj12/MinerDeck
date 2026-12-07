/**
 * Domain types shared by every MinerDeck package.
 *
 * Units are fixed so adapters can't mix them up:
 *   hashrate  → hashes per second (H/s), always. Convert only for display.
 *   power     → watts
 *   money     → the configured fiat currency (USD by default)
 *   time      → Date objects in the API, Unix seconds in storage
 */

/** Lower-case coin id as MinerDeck knows it, e.g. "pearl". Exchanges map it to their own symbols. */
export type CoinId = string;

export interface MinerStats {
  /** Adapter id, e.g. "krig". */
  miner: string;
  version?: string;
  /** Total hashrate reported by the miner, H/s. */
  hashrate: number;
  accepted: number;
  rejected: number;
  stale: number;
  /** Per-device breakdown when the miner exposes it. */
  devices?: Array<{ index: number; name?: string; hashrate: number; pci?: string }>;
  /** Some miners report their own sensors (bzminer); used when no GpuSensor is available. */
  gpus?: GpuReading[];
}

export interface GpuReading {
  index: number;
  name: string;
  watts: number | null;
  tempC: number | null;
  memTempC?: number | null;
  fanPct?: number | null;
  coreMHz?: number | null;
  memMHz?: number | null;
  utilPct?: number | null;
  vendor?: "nvidia" | "amd" | "intel" | "unknown";
}

export interface NetworkStats {
  coin: CoinId;
  /** Network hashrate, H/s. */
  hashrate: number;
  /** Average seconds between blocks. */
  blockTimeSec: number;
  /** Coins per block paid to miners. */
  blockReward: number;
  /** Pool fee as a fraction (0.03 = 3%). */
  poolFee: number;
  height?: number;
}

export interface AccountStats {
  coin: CoinId;
  confirmed: number;
  unconfirmed: number;
  payoutThreshold: number;
  /** Seconds for pending rewards to mature into confirmed (e.g. 100 blocks × block time). */
  maturationSec?: number;
  /** Payout batch schedule, if the pool pays in runs (e.g. hourly at :09). */
  payoutRun?: { everyMinutes: number; atMinute: number };
  rewardLast7d?: number;
  totalPaid?: number;
}

export interface WorkerStats {
  name: string;
  online: boolean;
  /** Pool-side average hashrates, H/s. */
  hashrate30m: number;
  hashrate3h: number;
  hashrate24h: number;
  valid: number;
  stale: number;
  invalid: number;
  lastShareAt: Date | null;
  /** Miner software string as the pool sees it, e.g. "krig/1.8.2". */
  agent?: string;
}

export interface Payout {
  /** Unique per pool, normally the blockchain transaction id. */
  id: string;
  coin: CoinId;
  at: Date;
  amount: number;
  fee: number;
  status: string;
  txid?: string;
}

export interface Quote {
  /** Exchange symbol, e.g. "PEARL-USD". */
  symbol: string;
  price: number;
  bid?: number;
  ask?: number;
  /** Fractional 24 h change, e.g. -0.021 for -2.1%. */
  change24h?: number | null;
  at: Date;
  source: string;
}

/** Clock settings a profile may apply (only on miners whose adapter supports them). */
export interface ClockSettings {
  // `| undefined` matches what the zod config schema produces for optional fields.
  coreLockMHz?: number | undefined;
  coreOffsetMHz?: number | undefined;
  memLockMHz?: number | undefined;
  memOffsetMHz?: number | undefined;
  powerLimitW?: number | undefined;
}

export interface PoolRef {
  adapter: string;
  /** Stratum URL the miner connects to. */
  url: string;
}

/** Wall-power reading from a smart plug or PDU (Shelly, Tasmota, etc.). */
export interface PowerReading {
  watts: number;
  source: "wall";
  vendor: "shelly" | "tasmota" | "custom";
  totalKwh?: number | null;
}
