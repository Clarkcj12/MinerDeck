/**
 * Watchdog & safety guards:
 *   - auto-start at boot and restart dead/stalled miners (with hourly cap)
 *   - timed pause auto-resume when `state.pausedUntil` expires
 *   - scheduled quiet/peak profile switching or auto-pausing
 *   - thermal protection: step down to fallbackProfile or stop if GPU stays critically hot
 *   - breakeven auto-stop with hysteresis auto-resume when profitability returns
 */
import {
  activeSchedule,
  coinsPerDay,
  effectiveTariff,
  formatFiat,
  formatTemp,
  heatCredit,
  powerCostPerDay,
} from "@minerdeck/core";
import { totalWatts, type State } from "./state.js";

export interface WatchdogDeps {
  state: State;
  restart: (profile: string, reason: string, actor?: string) => void;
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
  private gaveUpNotified = false;
  private hotSince: number | null = null;
  private belowSince: number | null = null;
  private aboveSince: number | null = null;
  private activeScheduleName: string | null = null;
  private preScheduleProfile: string | null = null;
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
    if (this.checkSchedule(now)) return;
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
    if (!reason) {
      this.gaveUpNotified = false;
      return;
    }

    this.restarts = this.restarts.filter((t) => now - t < 3_600_000);
    if (this.restarts.length >= cfg.maxRestartsPerHour) {
      if (!this.gaveUpNotified) {
        this.gaveUpNotified = true;
        state.log(
          `watchdog: ${reason}, but it already restarted ${this.restarts.length}× this hour — leaving it`,
        );
        this.d.notify?.(
          "Miner keeps failing",
          `${reason}. Watchdog gave up after ${this.restarts.length} restarts this hour.`,
          5,
        );
      }
      return;
    }
    this.gaveUpNotified = false;
    this.restarts.push(now);
    this.resetTimers(now);
    state.log(`watchdog: ${reason} — starting "${state.config.machine.profiles[profile]!.name}"`);
    // Starting at boot is expected; anything else is worth a phone notification.
    if (reason !== "no miner running" || now - this.d.startedAt > 600_000) {
      this.d.notify?.("Miner restarted", `Watchdog: ${reason}.`, 4);
    }
    this.d.restart(profile, reason, "watchdog");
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
      this.d.restart(profile, "pause ended", "watchdog");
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
      this.d.restart(fb, `thermal protection (${hot})`, "thermal");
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

  private checkSchedule(now: number): boolean {
    const { state } = this.d;
    const schedules = state.config.machine.schedules;
    if (
      !schedules?.length ||
      state.busy ||
      this.d.tuning() ||
      state.userStopped ||
      state.pausedUntil != null
    ) {
      return false;
    }
    const profiles = state.config.machine.profiles;
    const rule = activeSchedule(schedules, new Date(now));
    if (rule) {
      const ruleIdx = schedules.indexOf(rule);
      const ruleKey = `${ruleIdx}:${rule.name}:${rule.action}:${rule.profile ?? ""}`;
      if (this.activeScheduleName === ruleKey) return false;
      this.activeScheduleName = ruleKey;
      if (rule.action === "pause") {
        if (!state.autoStopped) {
          state.resumeProfile = state.local.activeProfile ?? state.config.machine.autostartProfile ?? null;
          state.autoStopped = true;
          state.autoStopReason = `schedule: ${rule.name}`;
          state.log(`schedule "${rule.name}" active — pausing miner`);
          this.d.stop?.(state.autoStopReason, "schedule");
          return true;
        }
        return false;
      }
      if (
        rule.action === "profile" &&
        rule.profile &&
        Object.hasOwn(profiles, rule.profile) &&
        state.local.activeProfile !== rule.profile
      ) {
        this.preScheduleProfile ??=
          state.local.activeProfile ?? state.config.machine.autostartProfile ?? null;
        state.autoStopped = false;
        state.autoStopReason = null;
        this.resetTimers(now);
        state.log(`schedule "${rule.name}" active — switching to "${profiles[rule.profile]!.name}"`);
        this.d.restart(rule.profile, `schedule: ${rule.name}`, "schedule");
        return true;
      }
      return false;
    }

    // No schedule active: restore if we paused or switched for a schedule.
    if (this.activeScheduleName != null) {
      const prevName = this.activeScheduleName.split(":")[1] ?? this.activeScheduleName;
      this.activeScheduleName = null;
      if (state.autoStopped && state.autoStopReason?.startsWith("schedule:")) {
        const profile = state.resumeProfile ?? state.config.machine.autostartProfile;
        state.autoStopped = false;
        state.autoStopReason = null;
        if (profile && Object.hasOwn(profiles, profile)) {
          this.resetTimers(now);
          state.log(`schedule "${prevName}" ended — resuming "${profiles[profile]!.name}"`);
          this.d.restart(profile, `schedule "${prevName}" ended`, "schedule");
          return true;
        }
      } else if (
        this.preScheduleProfile &&
        Object.hasOwn(profiles, this.preScheduleProfile) &&
        state.local.activeProfile !== this.preScheduleProfile
      ) {
        const restore = this.preScheduleProfile;
        this.preScheduleProfile = null;
        this.resetTimers(now);
        state.log(
          `schedule "${prevName}" ended — restoring "${state.config.machine.profiles[restore]!.name}"`,
        );
        this.d.restart(restore, `schedule "${prevName}" ended`, "schedule");
        return true;
      }
      this.preScheduleProfile = null;
    }
    return false;
  }

  private checkBreakeven(now: number): boolean {
    const { state } = this.d;
    const ba = state.config.machine.breakevenAutostop;
    if (!ba.enabled || state.busy || this.d.tuning()) return false;
    const net = state.pool.network;
    const price = state.price.quote?.price ?? 0;
    if (!net || !(price > 0)) return false;

    const atDate = new Date(now);
    const rate = effectiveTariff(state.config.electricity, atDate);
    const effRate = ba.includeHeating
      ? rate - heatCredit(rate, state.config.electricity.heating, atDate)
      : rate;
    const cur = state.config.currency;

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
          const pxStr = formatFiat(price, cur, 3);
          const beStr = formatFiat(be, cur, 3);
          state.log(`price ${pxStr} below break-even ${beStr} — pausing`);
          this.d.notify?.(
            "Mining auto-paused",
            `Price ${pxStr} is below break-even ${beStr}. Will auto-resume when profitable.`,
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
            const pxStr = formatFiat(price, cur, 3);
            state.log(`price ${pxStr} recovered above break-even — resuming`);
            this.d.notify?.(
              "Mining resumed",
              `Price ${pxStr} recovered above break-even. Resuming "${state.config.machine.profiles[profile]!.name}".`,
              3,
            );
            this.d.restart(profile, "break-even recovered", "breakeven");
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
