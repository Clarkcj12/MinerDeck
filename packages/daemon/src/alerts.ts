/**
 * Alert evaluator: continuously checks `config.alerts` (temperature, hashrate drop,
 * offline workers, and coin price moves), populates `state.alerts`, and dispatches
 * deduplicated notifications with episode tracking & cooldown so notifiers are never flooded.
 */
import { formatFiat, formatTemp } from "@minerdeck/core";
import type { State } from "./state.js";

export interface AlertEvaluatorDeps {
  state: State;
  notify?: (title: string, message: string, priority: 3 | 4 | 5) => void;
  cooldownMs?: number;
}

export class AlertEvaluator {
  private lastNotified = new Map<string, number>();
  private activeKeys = new Set<string>();
  private baselines = new Map<string, number>();
  private effBaselines = new Map<string, number>();
  private lastProfile = new Map<string, string | null>();
  private dropSince = new Map<string, number>();
  private effDropSince = new Map<string, number>();
  private priceAnchor: { price: number; at: number } | null = null;
  private cooldownMs: number;

  constructor(private d: AlertEvaluatorDeps) {
    this.cooldownMs = d.cooldownMs ?? 15 * 60_000;
  }

  /**
   * Notify on transition into an active alert state (respecting cooldown).
   * Ongoing unchanged alerts stay visible in `state.alerts` without re-buzzing until cleared or
   * the extended cooldown elapses.
   */
  private emitNotify(
    key: string,
    title: string,
    message: string,
    priority: 3 | 4 | 5,
    now: number,
    nextActiveKeys: Set<string>,
    customCooldownMs?: number,
  ): void {
    nextActiveKeys.add(key);
    const cd = customCooldownMs ?? this.cooldownMs;
    const prev = this.lastNotified.get(key) ?? 0;
    // If already active from previous tick, only re-notify after a much longer interval (4× cooldown)
    const effectiveCd = this.activeKeys.has(key) ? Math.max(cd * 4, 3_600_000) : cd;
    if (now - prev < effectiveCd) return;
    this.lastNotified.set(key, now);
    this.d.notify?.(title, message, priority);
  }

  tick(now = Date.now()): string[] {
    const { state } = this.d;
    const cfg = state.config;
    const rules = cfg.alerts;
    const unit = cfg.tempUnit;
    const active: string[] = [];
    const nextActiveKeys = new Set<string>();

    // 1. GPU core temp, VRAM/memory junction temp, and stalled-fan checks (local + online agents)
    const checkGpus = (machine: string, gpus: typeof state.local.gpus) => {
      for (const g of gpus) {
        if (g.tempC != null && g.tempC >= rules.maxTempC) {
          const msg = `${machine} GPU ${g.index} temp ${formatTemp(g.tempC, unit)} (>= ${formatTemp(rules.maxTempC, unit)})`;
          active.push(msg);
          this.emitNotify(`temp:${machine}:${g.index}`, "High GPU temperature", msg, 4, now, nextActiveKeys);
        }
        if (rules.maxMemTempC != null && g.memTempC != null && g.memTempC >= rules.maxMemTempC) {
          const msg = `${machine} GPU ${g.index} VRAM ${formatTemp(g.memTempC, unit)} (>= ${formatTemp(rules.maxMemTempC, unit)})`;
          active.push(msg);
          this.emitNotify(
            `memtemp:${machine}:${g.index}`,
            "High GPU memory temperature",
            msg,
            4,
            now,
            nextActiveKeys,
          );
        }
        if (
          rules.minFanPct != null &&
          g.fanPct != null &&
          g.tempC != null &&
          g.tempC >= 60 &&
          g.fanPct < rules.minFanPct
        ) {
          const msg = `${machine} GPU ${g.index} fan ${Math.round(g.fanPct)}% (< ${rules.minFanPct}%) at ${formatTemp(g.tempC, unit)}`;
          active.push(msg);
          this.emitNotify(`fan:${machine}:${g.index}`, "GPU fan stalled / low", msg, 5, now, nextActiveKeys);
        }
      }
    };
    checkGpus(cfg.machine.name, state.local.gpus);
    for (const ag of state.agents.values()) {
      if (now - ag.seenAt <= 30_000) checkGpus(ag.name, ag.gpus);
    }

    // 2. Hashrate, efficiency (H/W), and rejected-share checks (reset baselines on profile switch!)
    const checkMachineHealth = (
      machine: string,
      profile: string | null,
      miner: typeof state.local.miner,
      watts: number | null,
      pausedOrTuning: boolean,
    ) => {
      const prevProfile = this.lastProfile.get(machine);
      if (prevProfile !== undefined && prevProfile !== profile) {
        this.baselines.delete(machine);
        this.effBaselines.delete(machine);
        this.dropSince.delete(machine);
        this.effDropSince.delete(machine);
      }
      this.lastProfile.set(machine, profile);

      const hashrate = miner?.hashrate ?? null;
      if (pausedOrTuning || hashrate == null || hashrate <= 0) {
        this.dropSince.delete(machine);
        this.effDropSince.delete(machine);
        if (pausedOrTuning) {
          this.baselines.delete(machine);
          this.effBaselines.delete(machine);
        }
        return;
      }

      // Hashrate drop
      const prev = this.baselines.get(machine);
      if (prev == null) {
        this.baselines.set(machine, hashrate);
      } else {
        const dropPct = ((prev - hashrate) / prev) * 100;
        if (dropPct >= rules.hashrateDropPct) {
          const since = this.dropSince.get(machine) ?? now;
          this.dropSince.set(machine, since);
          if (now - since >= 30_000) {
            const msg = `${machine} hashrate dropped ${dropPct.toFixed(0)}% below baseline`;
            active.push(msg);
            this.emitNotify(`hr:${machine}`, "Hashrate drop", msg, 4, now, nextActiveKeys);
          }
        } else {
          this.dropSince.delete(machine);
          this.baselines.set(machine, prev * 0.95 + hashrate * 0.05);
        }
      }

      // Efficiency (H/W) degradation
      if (rules.efficiencyDropPct != null && watts != null && watts > 0) {
        const eff = hashrate / watts;
        const prevEff = this.effBaselines.get(machine);
        if (prevEff == null) {
          this.effBaselines.set(machine, eff);
        } else {
          const effDrop = ((prevEff - eff) / prevEff) * 100;
          if (effDrop >= rules.efficiencyDropPct) {
            const since = this.effDropSince.get(machine) ?? now;
            this.effDropSince.set(machine, since);
            if (now - since >= 60_000) {
              const msg = `${machine} efficiency (H/W) degraded ${effDrop.toFixed(0)}%`;
              active.push(msg);
              this.emitNotify(`eff:${machine}`, "Efficiency degraded", msg, 4, now, nextActiveKeys);
            }
          } else {
            this.effDropSince.delete(machine);
            this.effBaselines.set(machine, prevEff * 0.95 + eff * 0.05);
          }
        }
      }

      // High rejected share rate
      if (rules.maxRejectedPct != null && miner) {
        const total = miner.accepted + miner.rejected;
        if (total >= 20) {
          const rejPct = (miner.rejected / total) * 100;
          if (rejPct >= rules.maxRejectedPct) {
            const msg = `${machine} rejected shares ${rejPct.toFixed(1)}% (${miner.rejected}/${total})`;
            active.push(msg);
            this.emitNotify(`rej:${machine}`, "High rejected shares", msg, 4, now, nextActiveKeys);
          }
        }
      }
    };
    const localPaused = Boolean(
      state.userStopped || state.autoStopped || state.pausedUntil != null || state.busy,
    );
    const localWatts =
      state.local.wallWatts ??
      state.local.gpus.reduce<number | null>(
        (acc, g) => (g.watts != null ? (acc ?? 0) + g.watts : acc),
        null,
      );
    checkMachineHealth(
      cfg.machine.name,
      state.local.activeProfile,
      state.local.miner,
      localWatts,
      localPaused,
    );
    for (const ag of state.agents.values()) {
      if (now - ag.seenAt <= 30_000) {
        const agPaused = Boolean(ag.autoStopped || ag.pausedUntil != null || ag.busy || ag.tune?.running);
        const agWatts =
          ag.wallWatts ??
          ag.gpus.reduce<number | null>((acc, g) => (g.watts != null ? (acc ?? 0) + g.watts : acc), null);
        checkMachineHealth(ag.name, ag.activeProfile, ag.miner, agWatts, agPaused);
      }
    }

    // 3. Offline workers / stale pool shares (only when not intentionally stopped/paused)
    const offlineThresholdMs = rules.workerOfflineMinutes * 60_000;
    const localWorker = cfg.machine.profiles[state.local.activeProfile ?? ""]?.worker;
    for (const w of state.pool.workers) {
      if (w.name === localWorker && localPaused) continue;
      const ageMs = w.lastShareAt ? now - w.lastShareAt.getTime() : null;
      if (!w.online && ageMs != null && ageMs >= offlineThresholdMs) {
        const mins = Math.round(ageMs / 60_000);
        const msg = `Worker "${w.name}" offline (${mins} min since last share)`;
        active.push(msg);
        this.emitNotify(`offline:${w.name}`, "Worker offline", msg, 4, now, nextActiveKeys);
      }
    }
    for (const agCfg of cfg.agents) {
      const rep = state.agents.get(agCfg.name);
      if (rep && now - rep.seenAt >= offlineThresholdMs) {
        const mins = Math.round((now - rep.seenAt) / 60_000);
        const msg = `Agent "${agCfg.name}" unreachable (${mins} min)`;
        active.push(msg);
        this.emitNotify(`agent-offline:${agCfg.name}`, "Agent unreachable", msg, 4, now, nextActiveKeys);
      }
    }

    // 4. Price move alerts (notifies once per direction + 5% band, with 4h cooldown)
    const quote = state.price.quote;
    if (quote && quote.price > 0) {
      if (!this.priceAnchor || now - this.priceAnchor.at >= 3_600_000) {
        this.priceAnchor = { price: quote.price, at: now };
      }
      const chgPct =
        quote.change24h != null
          ? quote.change24h * 100
          : ((quote.price - this.priceAnchor.price) / this.priceAnchor.price) * 100;
      if (Math.abs(chgPct) >= rules.priceMovePct) {
        const dir = chgPct >= 0 ? "up" : "down";
        const band = Math.floor(Math.abs(chgPct) / 5) * 5;
        const msg = `${cfg.coin.toUpperCase()} price ${dir} ${Math.abs(chgPct).toFixed(1)}% (${formatFiat(quote.price, cfg.currency, 4)})`;
        active.push(msg);
        this.emitNotify(`price:${dir}:${band}`, "Price alert", msg, 3, now, nextActiveKeys, 4 * 3_600_000);
      }
    }

    this.activeKeys = nextActiveKeys;
    const changed = active.length !== state.alerts.length || active.some((a, i) => a !== state.alerts[i]);
    if (changed) {
      state.alerts = active;
      state.changed();
    }
    return active;
  }
}
