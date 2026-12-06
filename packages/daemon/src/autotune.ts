/**
 * Auto-tune: try a list of core-clock locks (and optional power limits / memory locks) on a profile,
 * measure each for a fixed window, and keep the one with the best *profit per day* at the current
 * price and tariff (not raw efficiency — at cheap power the fastest setting can win). Saves the
 * winner as a new profile and supports safe mid-run cancellation.
 */
import {
  coinsPerDay,
  effectiveTariff,
  heatCredit,
  tuneScore,
  type ClockSettings,
  type Config,
} from "@minerdeck/core";
import type { State } from "./state.js";

export interface TuneResult {
  coreLockMHz: number;
  powerLimitW?: number;
  memLockMHz?: number;
  hashrate: number;
  watts: number;
  profitPerDay: number;
}

export interface TuneProgress {
  running: boolean;
  step: number;
  steps: number;
  current: number | null;
  currentPowerLimitW?: number | null;
  currentMemLockMHz?: number | null;
  results: TuneResult[];
  best: TuneResult | null;
  savedAs: string | null;
  error: string | null;
  cancelled?: boolean;
}

export interface TuneRunSummary {
  at: number;
  profile: string;
  best: TuneResult;
  savedAs: string;
}

interface TuneCandidate {
  coreLockMHz: number;
  powerLimitW?: number;
  memLockMHz?: number;
}

export interface AutotuneDeps {
  state: State;
  /** Start a profile with overridden clocks and resolve once it's launched. */
  startWithClocks: (profile: string, clocks: ClockSettings) => Promise<void>;
  saveConfig: (c: Config) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  notify?: (title: string, message: string) => void;
}

export const MAX_TUNE_CANDIDATES = 24;

export class Autotune {
  progress: TuneProgress | null = null;
  history: TuneRunSummary[] = [];
  private sleep: (ms: number) => Promise<void>;
  private cancelRequested = false;

  constructor(private d: AutotuneDeps) {
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get running(): boolean {
    return !!this.progress?.running;
  }

  /** Request cancellation of an active tune run; restores the base profile cleanly. */
  cancel(): string {
    if (!this.running) return "autotune not running";
    this.cancelRequested = true;
    this.d.state.log("cancelling auto-tune…");
    return "cancelling auto-tune";
  }

  /** Returns immediately; progress is in `this.progress`. */
  start(profileKey: string): string {
    const { state } = this.d;
    const base = state.config.machine.profiles[profileKey];
    if (!base) return `no profile "${profileKey}"`;
    if (this.running || state.busy) return "busy";
    if (!state.pool.network || !state.price.quote) return "need pool and price data first";

    const atCfg = state.config.autotune;
    const candidates: TuneCandidate[] = [];
    const powerLimits = atCfg.powerLimitW?.length ? atCfg.powerLimitW : [undefined];
    const memLocks = atCfg.memLockMHz?.length ? atCfg.memLockMHz : [undefined];
    for (const coreLockMHz of atCfg.coreLockMHz) {
      for (const powerLimitW of powerLimits) {
        for (const memLockMHz of memLocks) {
          candidates.push({
            coreLockMHz,
            ...(powerLimitW !== undefined ? { powerLimitW } : {}),
            ...(memLockMHz !== undefined ? { memLockMHz } : {}),
          });
        }
      }
    }

    if (candidates.length > MAX_TUNE_CANDIDATES) {
      return `too many autotune combinations (${candidates.length}; max ${MAX_TUNE_CANDIDATES})`;
    }

    this.cancelRequested = false;
    this.progress = {
      running: true,
      step: 0,
      steps: candidates.length,
      current: null,
      currentPowerLimitW: null,
      currentMemLockMHz: null,
      results: [],
      best: null,
      savedAs: null,
      error: null,
      cancelled: false,
    };
    void this.run(profileKey, candidates);
    const minutes = Math.round((candidates.length * (atCfg.warmupSec + atCfg.measureSec)) / 60);
    return `tuning ${candidates.length} settings, about ${minutes} min`;
  }

  private async sleepCancellable(ms: number): Promise<boolean> {
    if (this.cancelRequested) return false;
    // Fast path for test-injected instant sleeps or short delays
    if (ms <= 2000 || this.d.sleep) {
      await this.sleep(ms);
      return !this.cancelRequested;
    }
    let left = ms;
    while (left > 0) {
      const chunk = Math.min(left, 2000);
      await this.sleep(chunk);
      if (this.cancelRequested) return false;
      left -= chunk;
    }
    return true;
  }

  private async run(key: string, candidates: TuneCandidate[]): Promise<void> {
    const { state } = this.d;
    const p = this.progress!;
    const base = state.config.machine.profiles[key]!;
    const { warmupSec, measureSec } = state.config.autotune;
    try {
      for (const [i, cand] of candidates.entries()) {
        if (this.cancelRequested) break;
        Object.assign(p, {
          step: i + 1,
          current: cand.coreLockMHz,
          currentPowerLimitW: cand.powerLimitW ?? null,
          currentMemLockMHz: cand.memLockMHz ?? null,
        });
        state.changed();

        const clocksFor: ClockSettings = { ...base.clocks };
        if (cand.coreLockMHz > 0) clocksFor.coreLockMHz = cand.coreLockMHz;
        else delete clocksFor.coreLockMHz;
        if (cand.powerLimitW !== undefined) {
          if (cand.powerLimitW > 0) clocksFor.powerLimitW = cand.powerLimitW;
          else delete clocksFor.powerLimitW;
        }
        if (cand.memLockMHz !== undefined) {
          if (cand.memLockMHz > 0) clocksFor.memLockMHz = cand.memLockMHz;
          else delete clocksFor.memLockMHz;
        }

        await this.d.startWithClocks(key, clocksFor);
        if (!(await this.sleepCancellable(warmupSec * 1000))) break;

        const hs: number[] = [];
        const ws: number[] = [];
        for (let t = 0; t < measureSec; t += 2) {
          if (!(await this.sleepCancellable(2000))) break;
          const w = state.local.gpus.reduce((s, g) => s + (g.watts ?? 0), 0);
          if (state.local.miner && w > 0) {
            hs.push(state.local.miner.hashrate);
            ws.push(w);
          }
        }
        if (this.cancelRequested) break;
        if (!hs.length) continue;

        const hashrate = avg(hs);
        const watts = avg(ws);
        const perHashDay =
          coinsPerDay(1, state.pool.network!, state.local.devFee) * (state.price.quote?.price ?? 0);
        const now = new Date();
        const rawRate = effectiveTariff(state.config.electricity, now);
        const effectiveRate = rawRate - heatCredit(rawRate, state.config.electricity.heating, now);
        const r: TuneResult = {
          coreLockMHz: cand.coreLockMHz,
          ...(cand.powerLimitW !== undefined ? { powerLimitW: cand.powerLimitW } : {}),
          ...(cand.memLockMHz !== undefined ? { memLockMHz: cand.memLockMHz } : {}),
          hashrate,
          watts,
          profitPerDay: tuneScore(hashrate, watts, perHashDay, effectiveRate),
        };
        p.results.push(r);
        const plTag = cand.powerLimitW ? ` / ${cand.powerLimitW}W` : "";
        const memTag = cand.memLockMHz ? ` / mem ${cand.memLockMHz}` : "";
        state.log(
          `tune ${cand.coreLockMHz || "stock"} MHz${plTag}${memTag}: ${(hashrate / 1e12).toFixed(1)} TH/s @ ${watts.toFixed(0)} W`,
        );
      }

      if (this.cancelRequested) {
        p.cancelled = true;
        p.error = "cancelled";
        state.log("auto-tune cancelled — restoring original profile");
        await this.d.startWithClocks(key, base.clocks ?? {}).catch(() => undefined);
        return;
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
      if (p.best.powerLimitW !== undefined) {
        if (p.best.powerLimitW > 0) clocksBest.powerLimitW = p.best.powerLimitW;
        else delete clocksBest.powerLimitW;
      }
      if (p.best.memLockMHz !== undefined) {
        if (p.best.memLockMHz > 0) clocksBest.memLockMHz = p.best.memLockMHz;
        else delete clocksBest.memLockMHz;
      }

      // Clone latest live config so edits made during the 20-minute tune are preserved.
      const next = structuredClone(state.config);
      const latestBase = next.machine.profiles[key] ?? base;
      next.machine.profiles[name] = {
        ...latestBase,
        name: `${latestBase.name} (tuned ${p.best.coreLockMHz || "stock"} MHz)`,
        clocks: clocksBest,
      };
      await this.d.saveConfig(next);
      state.config = next;
      p.savedAs = name;
      this.history.unshift({ at: Date.now(), profile: key, best: p.best, savedAs: name });
      this.history.length = Math.min(this.history.length, 10);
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
      this.cancelRequested = false;
      state.changed();
    }
  }
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
