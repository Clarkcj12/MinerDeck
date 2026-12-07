/**
 * In-memory live state and the snapshot every UI/API consumer reads.
 * Collectors write here; the server pushes snapshots to browsers on "change".
 */
import { EventEmitter } from "node:events";
import {
  effectiveTariff,
  estimatePayout,
  heatCredit,
  machineEconomics,
  type AccountStats,
  type Config,
  type GpuReading,
  type MinerStats,
  type NetworkStats,
  type Quote,
  type WorkerStats,
} from "@minerdeck/core";
import type { TuneProgress } from "./autotune.js";
import { VERSION } from "./version.js";

export const DAEMON_VERSION = VERSION;
export const AGENT_PROTOCOL_VERSION = 1;

export interface HistoryPoint {
  t: number;
  hashrate: number;
  watts: number | null;
}

export const AGENT_FRESH_MS = 30_000;

export function isAgentFresh(seenAt: number, nowMs: number): boolean {
  return nowMs - seenAt <= AGENT_FRESH_MS;
}

export interface AgentReport {
  name: string;
  worker: string | null;
  miner: MinerStats | null;
  devFee: number;
  gpus: GpuReading[];
  profiles: Record<string, string>;
  activeProfile: string | null;
  busy: string | null;
  pausedUntil?: number | null;
  autoStopped?: boolean;
  autoStopReason?: string | null;
  tune?: TuneProgress | null;
  alerts?: string[];
  protocolVersion?: number;
  version?: string;
  uptimeSec?: number;
  sentAt?: number;
  pollLatencyMs?: number;
  clockSkewMs?: number;
  wallWatts?: number | null;
  powerSource?: "wall" | "gpu";
  /** The user pressed Stop on that rig (optional: older agents don't report it). */
  userStopped?: boolean;
  seenAt: number;
}

export interface EventEntry {
  at: number;
  text: string;
}

export interface MachineView {
  name: string;
  worker: string | null;
  group?: string | null;
  source: "local" | "agent" | "pool";
  miner: string | null;
  hashrate: number;
  watts: number | null;
  gpuWatts?: number | null;
  powerSource?: "wall" | "gpu";
  efficiencyHw?: number | null;
  tempC: number | null;
  coinsPerDay: number;
  revenuePerDay: number;
  powerCostPerDay: number | null;
  profitPerDay: number | null;
  breakEven: number | null;
}

export class State extends EventEmitter {
  readonly startedAt = Date.now();
  local = {
    miner: null as MinerStats | null,
    devFee: 0,
    gpus: [] as GpuReading[],
    wallWatts: null as number | null,
    powerSource: "gpu" as "wall" | "gpu",
    activeProfile: null as string | null,
    updatedAt: 0,
  };
  pool = {
    network: null as NetworkStats | null,
    account: null as AccountStats | null,
    workers: [] as WorkerStats[],
    error: null as string | null,
    updatedAt: 0,
  };
  price = { quote: null as Quote | null, live: false, error: null as string | null };
  agents = new Map<string, AgentReport>();
  private historyBuf: HistoryPoint[] = [];
  private historyHead = 0;
  lastHistoryPoint: HistoryPoint | null = null;
  events: EventEntry[] = [];
  alerts: string[] = [];
  busy: string | null = null;
  userStopped = false;
  autoStopped = false;
  autoStopReason: string | null = null;
  pausedUntil: number | null = null;
  pauseReason: string | null = null;
  resumeProfile: string | null = null;

  constructor(public config: Config) {
    super();
    this.setMaxListeners(100);
  }

  /** Active last-hour history points (O(1) amortized eviction). */
  get history(): HistoryPoint[] {
    if (this.historyHead > 0) {
      this.historyBuf = this.historyBuf.slice(this.historyHead);
      this.historyHead = 0;
    }
    return this.historyBuf;
  }

  set history(pts: HistoryPoint[]) {
    this.historyBuf = pts;
    this.historyHead = 0;
    this.lastHistoryPoint = pts.at(-1) ?? null;
  }

  changed(): void {
    this.emit("change");
  }

  log(text: string): void {
    this.events.unshift({ at: Date.now(), text });
    this.events.length = Math.min(this.events.length, 200);
    this.emit("event", text);
    this.changed();
  }

  pushHistory(now = Date.now()): void {
    const m = this.local.miner;
    if (!m) return;
    const watts = this.local.wallWatts ?? totalWatts(this.local.gpus);
    const pt: HistoryPoint = { t: now, hashrate: m.hashrate, watts };
    this.historyBuf.push(pt);
    this.lastHistoryPoint = pt;
    const cutoff = now - 3_600_000;
    while (this.historyHead < this.historyBuf.length && this.historyBuf[this.historyHead]!.t < cutoff) {
      this.historyHead++;
    }
    if (this.historyHead > 256 && this.historyHead * 2 >= this.historyBuf.length) {
      this.historyBuf = this.historyBuf.slice(this.historyHead);
      this.historyHead = 0;
    }
  }

  /** Everything a dashboard needs, with money computed from live data. */
  snapshot(now = new Date(), opts?: { includeHistory?: boolean }) {
    const c = this.config;
    const net = this.pool.network;
    const price = this.price.quote?.price ?? 0;
    const rate = effectiveTariff(c.electricity, now);
    const econ = (hashrate: number, watts: number | null, devFee: number) =>
      net
        ? machineEconomics({ hashrate, watts, devFee }, net, price, rate)
        : { coinsPerDay: 0, revenuePerDay: 0, powerCostPerDay: null, profitPerDay: null, breakEven: null };

    const machines: MachineView[] = [];
    const covered = new Set<string>();
    const localWorker = c.machine.profiles[this.local.activeProfile ?? ""]?.worker ?? null;
    if (this.local.miner) {
      const gpuWatts = totalWatts(this.local.gpus);
      const watts = this.local.wallWatts ?? gpuWatts;
      const powerSource: "wall" | "gpu" = this.local.wallWatts != null ? "wall" : "gpu";
      machines.push({
        name: c.machine.name,
        worker: localWorker,
        group: c.machine.group ?? null,
        source: "local",
        miner: this.local.miner.miner,
        hashrate: this.local.miner.hashrate,
        watts,
        gpuWatts,
        powerSource,
        efficiencyHw: watts && watts > 0 ? this.local.miner.hashrate / watts : null,
        tempC: maxTemp(this.local.gpus),
        ...econ(this.local.miner.hashrate, watts, this.local.devFee),
      });
      if (localWorker) covered.add(localWorker);
    }
    const agentGroupByName = new Map(c.agents.map((ag) => [ag.name, ag.group ?? null]));
    for (const a of this.agents.values()) {
      if (!a.miner || !isAgentFresh(a.seenAt, now.getTime())) continue;
      const gpuWatts = totalWatts(a.gpus);
      const watts = a.wallWatts ?? gpuWatts;
      const powerSource: "wall" | "gpu" = a.wallWatts != null ? "wall" : "gpu";
      machines.push({
        name: a.name,
        worker: a.worker,
        group: agentGroupByName.get(a.name) ?? null,
        source: "agent",
        miner: a.miner.miner,
        hashrate: a.miner.hashrate,
        watts,
        gpuWatts,
        powerSource,
        efficiencyHw: watts && watts > 0 ? a.miner.hashrate / watts : null,
        tempC: maxTemp(a.gpus),
        ...econ(a.miner.hashrate, watts, a.devFee),
      });
      if (a.worker) covered.add(a.worker);
    }
    // Pool workers with no local/agent data: pool-side hashrate, unknown power (never guessed).
    for (const w of this.pool.workers) {
      if (!w.online || covered.has(w.name)) continue;
      machines.push({
        name: w.name,
        worker: w.name,
        source: "pool",
        miner: w.agent ?? null,
        hashrate: w.hashrate30m,
        watts: null,
        tempC: null,
        ...econ(w.hashrate30m, null, 0),
      });
    }

    const coins = sum(machines.map((m) => m.coinsPerDay));
    const revenue = sum(machines.map((m) => m.revenuePerDay));
    const power = sum(machines.map((m) => m.powerCostPerDay ?? 0));
    const heat = heatCredit(power, c.electricity.heating, now);
    const acct = this.pool.account;
    const includeHistory = opts?.includeHistory ?? true;
    return {
      at: now.getTime(),
      coin: c.coin,
      currency: c.currency,
      tempUnit: c.tempUnit,
      pricePerKwh: rate,
      price: this.price.quote,
      priceLive: this.price.live,
      priceError: this.price.error,
      network: net,
      account: acct,
      poolError: this.pool.error,
      workers: this.pool.workers,
      local: { ...this.local, profiles: profileNames(c) },
      machines,
      totals: {
        coinsPerDay: coins,
        revenuePerDay: revenue,
        powerCostPerDay: power,
        heatCreditPerDay: heat,
        profitPerDay: revenue - power + heat,
        breakEven: coins > 0 ? power / coins : null,
        // Pools pay on the CONFIRMED balance; pending rewards wait for their blocks to mature.
        // Pools that don't report a maturation time are treated as confirming instantly.
        payout: acct
          ? estimatePayout(
              {
                confirmed: acct.confirmed,
                pending: acct.unconfirmed,
                threshold: acct.payoutThreshold,
                maturationSec: acct.maturationSec ?? 0,
                coinsPerDay: coins,
                payoutRun: acct.payoutRun,
              },
              now,
            )
          : { state: "unknown" as const, confirmedInHours: null, payoutAt: null },
      },
      agents: [...this.agents.values()].map((a) => ({
        name: a.name,
        group: agentGroupByName.get(a.name) ?? null,
        online: isAgentFresh(a.seenAt, now.getTime()),
        profiles: a.profiles,
        activeProfile: a.activeProfile,
        busy: a.busy,
        pausedUntil: a.pausedUntil ?? null,
        autoStopped: a.autoStopped ?? false,
        autoStopReason: a.autoStopReason ?? null,
        tune: a.tune ?? null,
        alerts: a.alerts ?? [],
        protocolVersion: a.protocolVersion ?? 1,
        version: a.version ?? null,
        uptimeSec: a.uptimeSec ?? null,
        pollLatencyMs: a.pollLatencyMs ?? null,
        clockSkewMs: a.clockSkewMs ?? null,
        wallWatts: a.wallWatts ?? null,
        powerSource: a.powerSource ?? "gpu",
        gpus: a.gpus,
        miner: a.miner,
      })),
      ...(includeHistory ? { history: this.history } : { historyPoint: this.lastHistoryPoint }),
      alerts: this.alerts,
      events: this.events.slice(0, 30),
      busy: this.busy,
      userStopped: this.userStopped,
      autoStopped: this.autoStopped,
      autoStopReason: this.autoStopReason,
      pausedUntil: this.pausedUntil,
      pauseReason: this.pauseReason,
    };
  }
}

export type Snapshot = ReturnType<State["snapshot"]>;

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

export function totalWatts(gpus: GpuReading[]): number | null {
  const w = gpus.map((g) => g.watts).filter((x): x is number => x != null);
  return w.length ? sum(w) : null;
}

function maxTemp(gpus: GpuReading[]): number | null {
  const t = gpus.map((g) => g.tempC).filter((x): x is number => x != null);
  return t.length ? Math.max(...t) : null;
}

function profileNames(c: Config): Record<string, string> {
  return Object.fromEntries(Object.entries(c.machine.profiles).map(([k, p]) => [k, p.name]));
}
