/**
 * Collectors fill State on their own schedules:
 *   local  (2 s)   — running miner's stats + GPU sensors
 *   pool   (2 min) — network, balance, workers
 *   price          — live stream with REST polling as fallback while the stream is quiet/down
 */
import type {
  GpuSensor,
  HttpGet,
  MinerAdapter,
  MinerContext,
  PoolAdapter,
  PowerMeterAdapter,
  PriceAdapter,
  PriceStream,
} from "@minerdeck/core";
import type { State } from "./state.js";

export interface CollectorDeps {
  state: State;
  http: HttpGet;
  readTail: NonNullable<MinerContext["readTail"]>;
  miners: Record<string, MinerAdapter>;
  pool: PoolAdapter;
  price: PriceAdapter;
  sensors: GpuSensor[];
  powerMeter?: PowerMeterAdapter | null;
  now?: () => number;
}

export class Collectors {
  private timers: NodeJS.Timeout[] = [];
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stream: PriceStream | null = null;
  private streamAliveAt = 0;
  private backoffMs = 2000;
  private stopped = false;
  /** One run of each poll at a time, so a slow older run can't land after (and overwrite) a newer one. */
  private localRun: Promise<void> | null = null;
  private poolRun: Promise<void> | null = null;
  private priceRun: Promise<void> | null = null;
  private poolGen = 0;
  private priceGen = 0;
  private lastRestPriceAt = 0;

  constructor(private d: CollectorDeps) {}

  private get now() {
    return this.d.now?.() ?? Date.now();
  }

  start(): void {
    this.stopped = false;
    void this.tickLocal();
    void this.tickPool();
    this.openStream();
    this.timers.push(setInterval(() => void this.tickLocal(), 2000));
    this.timers.push(setInterval(() => void this.tickPool(), 120_000));
    this.timers.push(setInterval(() => void this.tickPriceFallback(), 10_000));
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stream?.close();
    this.stream = null;
    for (const s of this.d.sensors) s.stop?.();
  }

  /** Swap pool/price/powerMeter adapters live after a Settings change without restarting the daemon. */
  reloadAdapters(next: {
    pool?: PoolAdapter;
    price?: PriceAdapter;
    powerMeter?: PowerMeterAdapter | null;
  }): void {
    if ("powerMeter" in next) {
      this.d.powerMeter = next.powerMeter ?? null;
      if (!this.d.powerMeter) {
        this.d.state.local.wallWatts = null;
        this.d.state.local.powerSource = "gpu";
      }
    }
    if (next.pool) {
      this.d.pool = next.pool;
      this.poolGen++;
      this.poolRun = null;
    }
    if (next.price) {
      this.d.price = next.price;
      this.priceGen++;
      this.priceRun = null;
      this.lastRestPriceAt = 0;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.stream?.close();
      this.stream = null;
      this.streamAliveAt = 0;
      this.backoffMs = 2000;
      this.d.state.price.live = false;
      this.d.state.price.error = null;
      if (!this.stopped) {
        this.openStream();
        void this.tickPriceFallback();
      }
    }
    if (next.pool && !this.stopped) void this.tickPool();
  }

  /** Which profile's miner to read: the active one, else try each configured profile. */
  tickLocal(): Promise<void> {
    const run = (this.localRun ??= this.readLocal().finally(() => {
      if (this.localRun === run) this.localRun = null;
    }));
    return run;
  }

  private async readLocal(): Promise<void> {
    const { state, miners } = this.d;
    const profiles = state.config.machine.profiles;
    const order = [state.local.activeProfile, ...Object.keys(profiles)].filter(
      (k, i, a): k is string => !!k && a.indexOf(k) === i && k in profiles,
    );
    let found = null;
    for (const key of order) {
      const p = profiles[key]!;
      const adapter = miners[p.miner];
      if (!adapter) continue;
      const stats = await adapter
        .read({
          http: this.d.http,
          apiPort: p.apiPort,
          readTail: this.d.readTail,
          ...(p.logPath ? { logPath: p.logPath } : {}),
        })
        .catch(() => null);
      if (stats) {
        found = { key, stats, devFee: adapter.devFee(p.pool) };
        break;
      }
    }
    const [rawReadings, wallReading] = await Promise.all([
      Promise.all(this.d.sensors.map((s) => s.read().catch(() => []))).then((xs) => xs.flat()),
      this.d.powerMeter ? this.d.powerMeter.read(this.d.http).catch(() => null) : Promise.resolve(null),
    ]);
    // Ensure unique sequential indices across multi-vendor sensors (e.g., NVIDIA + AMD).
    const sensorReadings =
      this.d.sensors.length > 1 ? rawReadings.map((g, idx) => ({ ...g, index: idx })) : rawReadings;
    state.local.miner = found?.stats ?? null;
    state.local.devFee = found?.devFee ?? 0;
    if (found) state.local.activeProfile = found.key;
    state.local.gpus = sensorReadings.length ? sensorReadings : (found?.stats.gpus ?? []);
    state.local.wallWatts = wallReading ? wallReading.watts : null;
    state.local.powerSource = wallReading ? "wall" : "gpu";
    state.local.updatedAt = this.now;
    state.pushHistory(this.now);
    state.changed();
  }

  tickPool(): Promise<void> {
    const run = (this.poolRun ??= this.readPool().finally(() => {
      if (this.poolRun === run) this.poolRun = null;
    }));
    return run;
  }

  private async readPool(): Promise<void> {
    const gen = this.poolGen;
    const { state, pool, http } = this.d;
    const { coin, wallet } = state.config;
    try {
      const [network, account, workers] = await Promise.all([
        pool.network(coin, http),
        pool.account(coin, wallet, http),
        pool.workers(coin, wallet, http),
      ]);
      if (gen !== this.poolGen) return; // adapter swapped while in flight
      Object.assign(state.pool, { network, account, workers, error: null, updatedAt: this.now });
    } catch (e) {
      if (gen !== this.poolGen) return;
      state.pool.error = `${pool.displayName} unavailable: ${(e as Error).message}`;
    }
    state.changed();
  }

  private symbol(): string | null {
    const { state, price } = this.d;
    try {
      return price.symbol(state.config.coin, state.config.currency);
    } catch (e) {
      state.price.error = (e as Error).message;
      return null;
    }
  }

  private openStream(): void {
    const { state, price } = this.d;
    const sym = this.symbol();
    if (!sym || !price.stream || this.stopped) return;
    this.stream = price.stream(
      sym,
      (q) => {
        state.price.quote = q;
        state.price.live = true;
        state.price.error = null;
        this.backoffMs = 2000;
        state.emit("price", q);
        state.changed();
      },
      () => {
        this.streamAliveAt = this.now;
      },
      () => {
        state.price.live = false;
        this.stream?.close();
        this.stream = null;
        if (this.stopped) return;
        const wait = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.openStream();
        }, wait);
      },
    );
  }

  /** REST spot price when the stream hasn't spoken for 30 s (or 60 s cadence for REST-only adapters). */
  tickPriceFallback(): Promise<void> {
    const run = (this.priceRun ??= this.readPriceFallback().finally(() => {
      if (this.priceRun === run) this.priceRun = null;
    }));
    return run;
  }

  private async readPriceFallback(): Promise<void> {
    const { state, price, http } = this.d;
    if (this.stream && this.now - this.streamAliveAt < 30_000 && state.price.quote) return;
    // REST-only adapters (like CoinGecko) are polled at most every 60s to respect public rate limits.
    if (!price.stream && this.lastRestPriceAt > 0 && this.now - this.lastRestPriceAt < 60_000) return;
    const gen = this.priceGen;
    const sym = this.symbol();
    if (!sym) {
      state.price.error ??= `${price.displayName} doesn't list ${state.config.coin}; set price.symbols in the config`;
      state.changed();
      return;
    }
    try {
      const q = await price.spot(sym, http);
      if (gen !== this.priceGen) return; // adapter swapped while in flight
      state.price.quote = q;
      state.price.live = false;
      state.price.error = null;
      this.lastRestPriceAt = this.now;
    } catch (e) {
      if (gen !== this.priceGen) return;
      state.price.error = `${price.displayName}: ${(e as Error).message}`;
    }
    state.changed();
  }
}
