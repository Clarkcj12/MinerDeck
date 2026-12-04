/**
 * Auto-tune: try a list of core-clock locks on a profile, measure each for a fixed window,
 * and keep the one with the best *profit per day* at the current price and tariff (not raw
 * efficiency — at cheap power the fastest setting can win). Saves the winner as a new profile.
 */
import { coinsPerDay, heatCredit, tuneScore, type ClockSettings, type Config } from "@minerdeck/core";
import type { State } from "./state.js";

export interface TuneResult {
  coreLockMHz: number;
  hashrate: number;
  watts: number;
  profitPerDay: number;
}

export interface TuneProgress {
  running: boolean;
  step: number;
  steps: number;
  current: number | null;
  results: TuneResult[];
  best: TuneResult | null;
  savedAs: string | null;
  error: string | null;
}

export interface AutotuneDeps {
  state: State;
  /** Start a profile with overridden clocks and resolve once it's launched. */
  startWithClocks: (profile: string, clocks: ClockSettings) => Promise<void>;
  saveConfig: (c: Config) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  notify?: (title: string, message: string) => void;
}

export class Autotune {
  progress: TuneProgress | null = null;
  private sleep: (ms: number) => Promise<void>;

  constructor(private d: AutotuneDeps) {
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get running(): boolean {
    return !!this.progress?.running;
  }

  /** Returns immediately; progress is in `this.progress`. */
  start(profileKey: string): string {
    const { state } = this.d;
    const base = state.config.machine.profiles[profileKey];
    if (!base) return `no profile "${profileKey}"`;
    if (this.running || state.busy) return "busy";
    if (!state.pool.network || !state.price.quote) return "need pool and price data first";
    const clocks = state.config.autotune.coreLockMHz;
    this.progress = {
      running: true,
      step: 0,
      steps: clocks.length,
      current: null,
      results: [],
      best: null,
      savedAs: null,
      error: null,
    };
    void this.run(profileKey, clocks);
    const minutes = Math.round(
      (clocks.length * (state.config.autotune.warmupSec + state.config.autotune.measureSec)) / 60,
    );
    return `tuning ${clocks.length} settings, about ${minutes} min`;
  }

  private async run(key: string, clocks: number[]): Promise<void> {
    const { state } = this.d;
    const p = this.progress!;
    const base = state.config.machine.profiles[key]!;
    const { warmupSec, measureSec } = state.config.autotune;
    try {
      for (const [i, mhz] of clocks.entries()) {
        Object.assign(p, { step: i + 1, current: mhz });
        state.changed();
        const clocksFor: ClockSettings = { ...base.clocks };
        if (mhz > 0) clocksFor.coreLockMHz = mhz;
        else delete clocksFor.coreLockMHz;
        await this.d.startWithClocks(key, clocksFor);
        await this.sleep(warmupSec * 1000);
        const hs: number[] = [];
        const ws: number[] = [];
        for (let t = 0; t < measureSec; t += 2) {
          await this.sleep(2000);
          const w = state.local.gpus.reduce((s, g) => s + (g.watts ?? 0), 0);
          if (state.local.miner && w > 0) {
            hs.push(state.local.miner.hashrate);
            ws.push(w);
          }
        }
        if (!hs.length) continue;
        const hashrate = avg(hs);
        const watts = avg(ws);
        const perHashDay =
          coinsPerDay(1, state.pool.network!, state.local.devFee) * (state.price.quote?.price ?? 0);
        const rawRate = state.config.electricity.pricePerKwh;
        const effectiveRate = rawRate - heatCredit(rawRate, state.config.electricity.heating, new Date());
        const r = {
          coreLockMHz: mhz,
          hashrate,
          watts,
          profitPerDay: tuneScore(hashrate, watts, perHashDay, effectiveRate),
        };
        p.results.push(r);
        state.log(`tune ${mhz || "stock"} MHz: ${(hashrate / 1e12).toFixed(1)} TH/s @ ${watts.toFixed(0)} W`);
      }
      p.best = p.results.reduce<TuneResult | null>(
        (b, r) => (!b || r.profitPerDay > b.profitPerDay ? r : b),
        null,
      );
      if (!p.best) throw new Error("no measurements — is the miner reporting?");
      const name = `${key}-tuned`;
      const clocksBest: ClockSettings = { ...base.clocks };
      if (p.best.coreLockMHz > 0) clocksBest.coreLockMHz = p.best.coreLockMHz;
      else delete clocksBest.coreLockMHz;
      const next = structuredClone(state.config);
      next.machine.profiles[name] = {
        ...base,
        name: `${base.name} (tuned ${p.best.coreLockMHz || "stock"} MHz)`,
        clocks: clocksBest,
      };
      await this.d.saveConfig(next);
      state.config = next;
      p.savedAs = name;
      await this.d.startWithClocks(name, clocksBest);
      this.d.notify?.(
        "Tuning done",
        `Best: ${p.best.coreLockMHz || "stock"} MHz, ${(p.best.hashrate / 1e12).toFixed(1)} TH/s @ ${p.best.watts.toFixed(0)} W.`,
      );
    } catch (e) {
      p.error = (e as Error).message;
      state.log(`tune failed: ${p.error}`);
      await this.d.startWithClocks(key, base.clocks ?? {}).catch(() => undefined);
    } finally {
      p.running = false;
      state.changed();
    }
  }
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
