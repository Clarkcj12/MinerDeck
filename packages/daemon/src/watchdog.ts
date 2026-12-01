/**
 * Watchdog: starts the autostart profile when nothing is mining (e.g. after a reboot) and
 * restarts a miner that died, reports zero hashrate, or stopped getting accepted shares.
 * Stays out of the way while the user has pressed Stop, while a switch is in progress, and
 * while an autotune is *running* (a finished tune must not disable it — MineDash bug).
 */
import type { State } from "./state.js";

export interface WatchdogDeps {
  state: State;
  restart: (profile: string, reason: string) => void;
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

  constructor(private d: WatchdogDeps) {
    this.acceptedAt = d.startedAt;
  }

  tick(now = Date.now()): void {
    const { state } = this.d;
    const cfg = state.config.machine.watchdog;
    if (!cfg.enabled || state.busy || state.userStopped || this.d.tuning()) return;
    if (now - this.d.startedAt < cfg.startupGraceSec * 1000) return;
    const profile = state.local.activeProfile ?? state.config.machine.autostartProfile;
    if (!profile || !(profile in state.config.machine.profiles)) return;

    const m = state.local.miner;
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
    this.noMinerSince = this.zeroSince = this.lastAccepted = null;
    this.acceptedAt = now + 120_000; // grace for the new miner's first share
    state.log(`watchdog: ${reason} — starting "${state.config.machine.profiles[profile]!.name}"`);
    // Starting at boot is expected; anything else is worth a phone notification.
    if (reason !== "no miner running" || now - this.d.startedAt > 600_000) {
      this.d.notify?.("Miner restarted", `Watchdog: ${reason}.`, 4);
    }
    this.d.restart(profile, reason);
  }
}
