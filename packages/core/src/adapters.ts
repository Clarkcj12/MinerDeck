/**
 * Plugin interfaces. An adapter teaches MinerDeck about one miner, pool, price source,
 * GPU sensor or notifier. Adapters must not spawn processes or touch the network except
 * through what they're handed — the daemon owns process lifetimes, retries and timeouts.
 */
import type {
  AccountStats,
  ClockSettings,
  CoinId,
  GpuReading,
  MinerStats,
  NetworkStats,
  Payout,
  PoolRef,
  PowerReading,
  Quote,
  WorkerStats,
} from "./types.js";

/** Minimal fetch-like function injected into adapters (lets tests replay fixtures). */
export type HttpGet = (
  url: string,
  init?: { timeoutMs?: number; headers?: Record<string, string> },
) => Promise<unknown>;

// ------------------------------------------------------------------ miners
export interface MinerProfileInput {
  /** Absolute path to the miner executable (the user installs miners themselves). */
  exePath: string;
  pool: PoolRef;
  wallet: string;
  worker: string;
  coin: CoinId;
  /** Port the miner's local stats API should listen on. */
  apiPort: number;
  clocks?: ClockSettings;
  /** Extra args the user added in the config (validated: no shell, passed as an argv array). */
  extraArgs?: string[];
}

export interface LaunchSpec {
  exe: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

export type StopMethod = "ctrl-c" | "sigint";

export interface MinerContext {
  http: HttpGet;
  apiPort: number;
  /** For log-based miners: reads the last `bytes` of a file (null if missing or stale). */
  readTail?: (path: string, bytes: number, maxAgeSec: number) => Promise<string | null>;
  logPath?: string;
}

export interface MinerAdapter {
  id: string;
  displayName: string;
  /** Process image name used to find running instances, e.g. "krig-miner.exe". */
  processNames: string[];
  capabilities: {
    coreLock: boolean;
    coreOffset: boolean;
    memLock: boolean;
    memOffset: boolean;
    powerLimit: boolean;
  };
  /** Dev fee as a fraction for a given pool (KRig: 0 on Kryptex, 0.03 elsewhere). */
  devFee(pool: PoolRef): number;
  /** How to stop it cleanly so it restores GPU settings itself. */
  stop: StopMethod;
  launch(profile: MinerProfileInput): LaunchSpec;
  /** Live stats from the running miner, or null if it isn't reachable. */
  read(ctx: MinerContext): Promise<MinerStats | null>;
}

export interface PayoutsOptions {
  /** Stop fetching once payouts are older than this date. */
  since?: Date;
  /** Stop fetching once a payout id is already known (pools return newest-first). */
  stopAtId?: (id: string) => boolean;
}

// ------------------------------------------------------------------ pools
export interface PoolAdapter {
  id: string;
  displayName: string;
  coins: CoinId[];
  network(coin: CoinId, http: HttpGet): Promise<NetworkStats>;
  account(coin: CoinId, wallet: string, http: HttpGet): Promise<AccountStats>;
  workers(coin: CoinId, wallet: string, http: HttpGet): Promise<WorkerStats[]>;
  payouts(coin: CoinId, wallet: string, http: HttpGet, opts?: PayoutsOptions): Promise<Payout[]>;
}

// ------------------------------------------------------------------ prices
export interface PriceStream {
  close(): void;
}

export interface PriceAdapter {
  id: string;
  displayName: string;
  /**
   * Exchange symbol for a coin, or null if the exchange doesn't list it.
   * Must be explicit — tickers collide (Coinbase "PRL" is Perle, not Pearl).
   */
  symbol(coin: CoinId, quote: string): string | null;
  spot(symbol: string, http: HttpGet): Promise<Quote>;
  /** Push updates on every trade where the exchange offers a stream. */
  stream?(
    symbol: string,
    onQuote: (q: Quote) => void,
    onAlive: () => void,
    onError: (e: unknown) => void,
  ): PriceStream;
  /** Close of the hour containing `at` (or the last trade before it) — used to value payouts. */
  closeAt(symbol: string, at: Date, http: HttpGet): Promise<number | null>;
}

// ------------------------------------------------------------------ sensors / notifiers
export interface GpuSensor {
  id: string;
  read(): Promise<GpuReading[]>;
  /** Optional cleanup hook for streaming sensors (e.g. persistent nvidia-smi -l). */
  stop?(): void;
}

/** Wall-power meter (smart plug / PDU) measuring real AC power draw and optional hard reboot. */
export interface PowerMeterAdapter {
  id: string;
  displayName: string;
  allowPowerCycle: boolean;
  read(http: HttpGet): Promise<PowerReading | null>;
  powerCycle?(http: HttpGet): Promise<void>;
}

export interface Notification {
  title: string;
  message: string;
  /** 1 (min) … 5 (urgent). */
  priority: 1 | 2 | 3 | 4 | 5;
  tags?: string[];
}

export interface Notifier {
  id: string;
  send(n: Notification): Promise<void>;
}
