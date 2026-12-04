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
  }

  /** Which profile's miner to read: the active one, else try each configured profile. */
  tickLocal(): Promise<void> {
    this.localRun ??= this.readLocal().finally(() => (this.localRun = null));
    return this.localRun;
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
    const sensorReadings = (await Promise.all(this.d.sensors.map((s) => s.read().catch(() => [])))).flat();
    state.local.miner = found?.stats ?? null;
    state.local.devFee = found?.devFee ?? 0;
    if (found) state.local.activeProfile = found.key;
    state.local.gpus = sensorReadings.length ? sensorReadings : (found?.stats.gpus ?? []);
    state.local.updatedAt = this.now;
    state.pushHistory(this.now);
    state.changed();
  }

  tickPool(): Promise<void> {
    this.poolRun ??= this.readPool().finally(() => (this.poolRun = null));
    return this.poolRun;
  }

  private async readPool(): Promise<void> {
    const { state, pool, http } = this.d;
    const { coin, wallet } = state.config;
    try {
      const [network, account, workers] = await Promise.all([
        pool.network(coin, http),
        pool.account(coin, wallet, http),
        pool.workers(coin, wallet, http),
      ]);
      Object.assign(state.pool, { network, account, workers, error: null, updatedAt: this.now });
    } catch (e) {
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

  /** REST spot price when the stream hasn't spoken for 30 s (or there is no stream). */
  tickPriceFallback(): Promise<void> {
    this.priceRun ??= this.readPriceFallback().finally(() => (this.priceRun = null));
    return this.priceRun;
  }

  private async readPriceFallback(): Promise<void> {
    const { state, price, http } = this.d;
    if (this.stream && this.now - this.streamAliveAt < 30_000 && state.price.quote) return;
    const sym = this.symbol();
    if (!sym) {
      state.price.error ??= `${price.displayName} doesn't list ${state.config.coin}; set price.symbols in the config`;
      state.changed();
      return;
    }
    try {
      state.price.quote = await price.spot(sym, http);
      state.price.live = false;
      state.price.error = null;
    } catch (e) {
      state.price.error = `${price.displayName}: ${(e as Error).message}`;
    }
    state.changed();
  }
}
