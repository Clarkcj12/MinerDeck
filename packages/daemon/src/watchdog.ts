/**
 * Watchdog & safety guards:
 *   - auto-start at boot and restart dead/stalled miners (with hourly cap)
 *   - timed pause auto-resume when `state.pausedUntil` expires
 *   - thermal protection: step down to fallbackProfile or stop if GPU stays critically hot
 *   - breakeven auto-stop with hysteresis auto-resume when profitability returns
 */
import { coinsPerDay, formatTemp, heatCredit, powerCostPerDay } from "@minerdeck/core";
import { totalWatts, type State } from "./state.js";

export interface WatchdogDeps {
  state: State;
  restart: (profile: string, reason: string) => void;
  stop?: (reason: string, actor: string) => void;
  notify?: (title: string, message: string, priority: 3 | 4 | 5) => void;
  tuning: () => boolean;
  startedAt: number;
}

export class Watchdog {
  private noMinerSince: number | null = null;
  private zeroSince: number | null = null;
  private lastAccepted: number | null = null;
  private acceptedAt: number;
  private restarts: number[] = [];
  private hotSince: number | null = null;
  private belowSince: number | null = null;
  private aboveSince: number | null = null;
  private lastSample: { hashrate: number; watts: number; devFee: number } | null = null;

  constructor(private d: WatchdogDeps) {
    this.acceptedAt = d.startedAt;
  }

  /** Clear stall/thermal timers after a manual switch or restart. */
  resetTimers(now = Date.now()): void {
    this.noMinerSince = null;
    this.zeroSince = null;
    this.lastAccepted = null;
    this.acceptedAt = now + 120_000;
    this.hotSince = null;
  }

  tick(now = Date.now()): void {
    const { state } = this.d;
    const m = state.local.miner;
    const watts = totalWatts(state.local.gpus);
    if (m && m.hashrate > 0 && watts && watts > 0) {
      this.lastSample = { hashrate: m.hashrate, watts, devFee: state.local.devFee };
    }

    if (this.checkPause(now)) return;
    if (this.checkThermal(now)) return;
    if (this.checkBreakeven(now)) return;

    const cfg = state.config.machine.watchdog;
    if (
      !cfg.enabled ||
      state.busy ||
      state.userStopped ||
      state.autoStopped ||
      state.pausedUntil != null ||
      this.d.tuning()
    ) {
      return;
    }
    if (now - this.d.startedAt < cfg.startupGraceSec * 1000) return;
    const profile = state.local.activeProfile ?? state.config.machine.autostartProfile;
    if (!profile || !(profile in state.config.machine.profiles)) return;

    let reason: string | null = null;
    if (!m) {
      this.noMinerSince ??= now;
      if (now - this.noMinerSince > cfg.noMinerSec * 1000) reason = "no miner running";
    } else {
      this.noMinerSince = null;
      if (m.hashrate <= 0) {
        this.zeroSince ??= now;
        if (now - this.zeroSince > cfg.zeroHashrateSec * 1000) reason = "hashrate is zero";
      } else this.zeroSince = null;
      if (m.accepted !== this.lastAccepted) {
        this.lastAccepted = m.accepted;
        this.acceptedAt = now;
      } else if (now - this.acceptedAt > cfg.noShareMinutes * 60_000) {
        reason = `no accepted share in ${cfg.noShareMinutes} min`;
      }
    }
    if (!reason) return;

    this.restarts = this.restarts.filter((t) => now - t < 3_600_000);
    if (this.restarts.length >= cfg.maxRestartsPerHour) {
      state.log(
        `watchdog: ${reason}, but it already restarted ${this.restarts.length}× this hour — leaving it`,
      );
      this.d.notify?.(
        "Miner keeps failing",
        `${reason}. Watchdog gave up after ${this.restarts.length} restarts this hour.`,
        5,
      );
      return;
    }
    this.restarts.push(now);
    this.resetTimers(now);
    state.log(`watchdog: ${reason} — starting "${state.config.machine.profiles[profile]!.name}"`);
    // Starting at boot is expected; anything else is worth a phone notification.
    if (reason !== "no miner running" || now - this.d.startedAt > 600_000) {
      this.d.notify?.("Miner restarted", `Watchdog: ${reason}.`, 4);
    }
    this.d.restart(profile, reason);
  }

  private checkPause(now: number): boolean {
    const { state } = this.d;
    if (state.pausedUntil == null || state.busy || now < state.pausedUntil) return false;
    state.pausedUntil = null;
    state.pauseReason = null;
    const profile = state.resumeProfile ?? state.config.machine.autostartProfile;
    if (profile && profile in state.config.machine.profiles) {
      this.resetTimers(now);
      state.log(`pause ended — resuming "${state.config.machine.profiles[profile]!.name}"`);
      this.d.restart(profile, "pause ended");
      return true;
    }
    return false;
  }

  private checkThermal(now: number): boolean {
    const { state } = this.d;
    const tp = state.config.machine.thermalProtection;
    if (!tp.enabled || state.busy || this.d.tuning() || !state.local.miner) {
      this.hotSince = null;
      return false;
    }
    const temps = state.local.gpus.map((g) => g.tempC).filter((t): t is number => t != null);
    const maxT = temps.length ? Math.max(...temps) : null;
    if (maxT == null || maxT < tp.criticalTempC) {
      if (maxT == null || maxT <= tp.criticalTempC - 3) this.hotSince = null;
      return false;
    }
    this.hotSince ??= now;
    if (now - this.hotSince < tp.durationSec * 1000) return false;
    this.hotSince = null;
    const unit = state.config.tempUnit;
    const hot = formatTemp(maxT, unit);
    const limit = formatTemp(tp.criticalTempC, unit);
    const fb = tp.fallbackProfile;
    if (fb && fb in state.config.machine.profiles && fb !== state.local.activeProfile) {
      state.log(
        `thermal protection: GPU ${hot} >= ${limit} — switching to "${state.config.machine.profiles[fb]!.name}"`,
      );
      this.d.notify?.(
        "Thermal throttle",
        `GPU hit ${hot} (>= ${limit}). Switched to "${state.config.machine.profiles[fb]!.name}".`,
        5,
      );
      this.resetTimers(now);
      this.d.restart(fb, `thermal protection (${hot})`);
      return true;
    }
    state.autoStopped = true;
    state.autoStopReason = `thermal protection (${hot})`;
    state.resumeProfile = state.local.activeProfile ?? state.config.machine.autostartProfile ?? null;
    state.log(`thermal protection: GPU ${hot} >= ${limit} — stopping miner`);
    this.d.notify?.("Thermal shutdown", `GPU stayed at ${hot} (>= ${limit}). Miner stopped for safety.`, 5);
    this.d.stop?.(state.autoStopReason, "thermal");
    return true;
  }

  private checkBreakeven(now: number): boolean {
    const { state } = this.d;
    const ba = state.config.machine.breakevenAutostop;
    if (!ba.enabled || state.busy || this.d.tuning()) return false;
    const net = state.pool.network;
    const price = state.price.quote?.price ?? 0;
    if (!net || !(price > 0)) return false;

    const rate = state.config.electricity.pricePerKwh;
    const effRate = ba.includeHeating
      ? rate - heatCredit(rate, state.config.electricity.heating, new Date(now))
      : rate;

    if (
      !state.userStopped &&
      !state.autoStopped &&
      state.pausedUntil == null &&
      state.local.activeProfile &&
      this.lastSample
    ) {
      const cpd = coinsPerDay(this.lastSample.hashrate, net, this.lastSample.devFee);
      const pwr = powerCostPerDay(this.lastSample.watts, effRate);
      const be = cpd > 0 ? pwr / cpd : null;
      if (be != null && price < be) {
        this.belowSince ??= now;
        if (now - this.belowSince >= ba.minutes * 60_000) {
          this.belowSince = null;
          this.aboveSince = null;
          state.resumeProfile = state.local.activeProfile;
          state.autoStopped = true;
          state.autoStopReason = "below break-even";
          state.log(`price $${price.toFixed(3)} below break-even $${be.toFixed(3)} — pausing`);
          this.d.notify?.(
            "Mining auto-paused",
            `Price $${price.toFixed(3)} is below break-even $${be.toFixed(3)}. Will auto-resume when profitable.`,
            4,
          );
          this.d.stop?.("below break-even", "breakeven");
          return true;
        }
      } else {
        this.belowSince = null;
      }
      return false;
    }

    if (state.autoStopped && state.autoStopReason === "below break-even" && this.lastSample) {
      const cpd = coinsPerDay(this.lastSample.hashrate, net, this.lastSample.devFee);
      const pwr = powerCostPerDay(this.lastSample.watts, effRate);
      const be = cpd > 0 ? pwr / cpd : null;
      const target = be != null ? be * (1 + ba.resumeMarginPct / 100) : null;
      if (target != null && price >= target) {
        this.aboveSince ??= now;
        if (now - this.aboveSince >= ba.resumeMinutes * 60_000) {
          this.aboveSince = null;
          const profile = state.resumeProfile ?? state.config.machine.autostartProfile;
          state.autoStopped = false;
          state.autoStopReason = null;
          if (profile && profile in state.config.machine.profiles) {
            this.resetTimers(now);
            state.log(`price $${price.toFixed(3)} recovered above break-even — resuming`);
            this.d.notify?.(
              "Mining resumed",
              `Price $${price.toFixed(3)} recovered above break-even. Resuming "${state.config.machine.profiles[profile]!.name}".`,
              3,
            );
            this.d.restart(profile, "break-even recovered");
            return true;
          }
        }
      } else {
        this.aboveSince = null;
      }
    }
    return false;
  }
}
