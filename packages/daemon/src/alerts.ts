/**
 * Warning-only alerts from `config.alerts`, for every machine the dashboard knows about: this PC,
 * paired agents (e.g. a laptop) and pool-only workers. Corrective actions stay in the Watchdog.
 *
 *   - GPU temperature   ≥ alerts.maxTempC for 30 s                 (clears 3 °C below)
 *   - Hashrate drop     ≥ alerts.hashrateDropPct below the machine's own recent median for 2 min
 *   - Rig offline       not known to be working for alerts.workerOfflineMinutes
 *   - Price move        24 h change ≥ alerts.priceMovePct for 60 s
 *
 * Active conditions are listed in `state.alerts` (the dashboard's Alerts panel). Notifications go
 * out when an alert starts and when it recovers, at most once per alert per cooldown window.
 * Machines the user stopped, paused or is tuning are skipped and their alerts cleared silently.
 *
 * State is keyed by a machine id ("local", "agent:<name>"), not the display name, so an agent that
 * happens to share this PC's name can't overwrite its alert state.
 */
import { formatFiat, formatTemp } from "@minerdeck/core";
import type { State } from "./state.js";

export interface AlertCheckerDeps {
  state: State;
  notify?: (title: string, message: string, priority: 3 | 4 | 5) => void;
  tuning: () => boolean;
  /** Minimum time between notifications for the same alert (the Alerts panel is always live). */
  cooldownMs?: number;
}

interface Slot {
  active: boolean;
  pendingSince: number | null;
  clearSince: number | null;
  message: string;
  lastNotifiedAt: number;
  notified: boolean;
}

interface Rule {
  raise: boolean;
  clear: boolean;
  onMs: number;
  offMs: number;
  title: string;
  message: string;
  recovered: string;
  priority: 3 | 4 | 5;
}

interface Watched {
  /** Stable key for alert state: "local" or "agent:<name>". */
  id: string;
  /** Display name used in messages. */
  name: string;
  local: boolean;
  /** Stopped, paused, auto-stopped, busy or tuning on purpose (for agents: per their last report). */
  suppressed: boolean;
  /** Fresh data from this machine (this PC: the local collector ran recently). */
  fresh: boolean;
  hashrate: number | null;
  tempC: number | null;
  gpus: State["local"]["gpus"];
  miner: State["local"]["miner"];
  watts: number | null;
  profile: string | null;
  worker: string | null;
}

const SAMPLE_MS = 10_000;
const BASELINE_MS = 15 * 60_000;
const WARMUP_MS = 5 * 60_000;
const POOL_FRESH_MS = 5 * 60_000;
const AGENT_FRESH_MS = 30_000;
const LOCAL_FRESH_MS = 30_000;
const QUOTE_FRESH_MS = 15 * 60_000;

function fmtHashrate(hs: number): string {
  const units: Array<[number, string]> = [
    [1e15, "PH/s"],
    [1e12, "TH/s"],
    [1e9, "GH/s"],
    [1e6, "MH/s"],
  ];
  const [div, unit] = units.find(([d]) => hs >= d) ?? [1, "H/s"];
  return `${(hs / div).toFixed(1)} ${unit}`;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export class AlertChecker {
  private slots = new Map<string, Slot>();
  /** Slots evaluated this tick: anything else (e.g. an unpaired agent) is dropped. */
  private touched = new Set<string>();
  private samples = new Map<string, { profile: string | null; points: Array<{ t: number; h: number }> }>();
  private lockedBaseline = new Map<string, number>();
  private effSamples = new Map<string, { profile: string | null; points: Array<{ t: number; e: number }> }>();
  private lockedEffBaseline = new Map<string, number>();
  /** Last time each machine / pool worker was known to be working (or deliberately stopped). */
  private okAt = new Map<string, number>();
  /** Pool workers that don't belong to this PC or a paired agent, once seen online. */
  private poolOnly = new Set<string>();

  constructor(private d: AlertCheckerDeps) {}

  tick(now = Date.now()): void {
    const { state } = this.d;
    this.touched.clear();
    const machines = this.watched(now);

    for (const m of machines) {
      this.checkTemp(m, now);
      this.checkHashrate(m, now);
      this.checkExtendedHealth(m, now);
    }
    this.checkOffline(machines, now);
    this.checkPrice(now);

    for (const key of this.slots.keys()) if (!this.touched.has(key)) this.slots.delete(key);
    const ids = new Set(machines.map((m) => m.id));
    for (const map of [this.samples, this.lockedBaseline, this.effSamples, this.lockedEffBaseline, this.okAt])
      for (const k of map.keys()) if (!ids.has(k) && !k.startsWith("pool:")) map.delete(k);

    const active = [...this.slots.entries()]
      .filter(([, s]) => s.active)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, s]) => s.message);
    if (JSON.stringify(active) !== JSON.stringify(state.alerts)) {
      state.alerts = active;
      state.changed();
    }
  }

  // ---------------------------------------------------------------- machines
  private watched(now: number): Watched[] {
    const { state } = this.d;
    const c = state.config;
    const localProfile = state.local.activeProfile;
    // Stale if the local collector stopped completing: don't keep sampling cached readings.
    const localFresh = now - state.local.updatedAt <= LOCAL_FRESH_MS;
    const out: Watched[] = [
      {
        id: "local",
        name: c.machine.name,
        local: true,
        suppressed:
          state.userStopped ||
          state.autoStopped ||
          (state.pausedUntil != null && state.pausedUntil > now) ||
          state.busy != null ||
          this.d.tuning(),
        fresh: localFresh,
        hashrate: localFresh ? (state.local.miner?.hashrate ?? null) : null,
        tempC: localFresh ? maxTemp(state.local.gpus.map((g) => g.tempC)) : null,
        gpus: localFresh ? state.local.gpus : [],
        miner: localFresh ? state.local.miner : null,
        watts: localFresh
          ? (state.local.wallWatts ??
            state.local.gpus.reduce<number | null>(
              (acc, g) => (g.watts != null ? (acc ?? 0) + g.watts : acc),
              null,
            ))
          : null,
        profile: localProfile,
        worker: c.machine.profiles[localProfile ?? ""]?.worker ?? null,
      },
    ];
    for (const ag of c.agents) {
      const r = state.agents.get(ag.name);
      const fresh = r != null && now - r.seenAt <= AGENT_FRESH_MS;
      out.push({
        id: `agent:${ag.name}`,
        name: ag.name,
        local: false,
        // Uses the last report even when stale: a laptop stopped and then shut is not "offline".
        suppressed:
          r != null &&
          (r.userStopped === true ||
            r.autoStopped === true ||
            (r.pausedUntil != null && r.pausedUntil > now) ||
            (fresh && (r.busy != null || r.tune?.running === true))),
        fresh,
        hashrate: fresh ? (r.miner?.hashrate ?? null) : null,
        tempC: fresh ? maxTemp(r.gpus.map((g) => g.tempC)) : null,
        gpus: fresh ? r.gpus : [],
        miner: fresh ? r.miner : null,
        watts: fresh
          ? (r.wallWatts ??
            r.gpus.reduce<number | null>((acc, g) => (g.watts != null ? (acc ?? 0) + g.watts : acc), null))
          : null,
        profile: fresh ? r.activeProfile : null,
        // Before the first report, assume the pool worker is named after the agent.
        worker: r?.worker ?? ag.name,
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- rules
  private checkTemp(m: Watched, now: number): void {
    const key = `temp:${m.id}`;
    // No hashrate requirement: a GPU that's hot after the miner crashed is still worth a warning.
    if (m.suppressed || !m.fresh || m.tempC == null) {
      this.silentClear(key);
      return;
    }
    const { maxTempC } = this.d.state.config.alerts;
    const unit = this.d.state.config.tempUnit;
    const t = formatTemp(m.tempC, unit);
    this.step(key, now, {
      raise: m.tempC >= maxTempC,
      clear: m.tempC <= maxTempC - 3,
      onMs: 30_000,
      offMs: 30_000,
      title: "GPU running hot",
      message: `${m.name}: GPU at ${t} (alert at ${formatTemp(maxTempC, unit)})`,
      recovered: `${m.name}: GPU back to ${t}`,
      priority: 4,
    });
  }

  private checkHashrate(m: Watched, now: number): void {
    const key = `hashrate:${m.id}`;
    let buf = this.samples.get(m.id);
    // No miner at all is the offline alert's job; 0 H/s from a running miner is a 100 % drop.
    if (m.suppressed || !m.fresh || m.hashrate == null) {
      this.samples.delete(m.id);
      this.lockedBaseline.delete(m.id);
      this.silentClear(key);
      return;
    }
    if (!buf || buf.profile !== m.profile) {
      // New or switched profile: a different hashrate is expected, so start a fresh baseline.
      buf = { profile: m.profile, points: [] };
      this.samples.set(m.id, buf);
      this.lockedBaseline.delete(m.id);
      this.silentClear(key);
    }
    const last = buf.points.at(-1);
    if (!last || now - last.t >= SAMPLE_MS) buf.points.push({ t: now, h: m.hashrate });
    while (buf.points.length && buf.points[0]!.t < now - BASELINE_MS) buf.points.shift();

    this.touched.add(key);
    if (now - buf.points[0]!.t < WARMUP_MS) return;
    const recent = buf.points.filter((p) => p.t >= now - 60_000).map((p) => p.h);
    const older = buf.points.filter((p) => p.t <= now - 120_000).map((p) => p.h);
    if (!recent.length || !older.length) return;

    const pct = this.d.state.config.alerts.hashrateDropPct;
    // Lock the baseline once a drop starts, so a lasting drop can't drag it down and "recover".
    const baseline = this.lockedBaseline.get(m.id) ?? median(older);
    if (baseline <= 0) return;
    const current = mean(recent);
    const raise = current <= baseline * (1 - pct / 100);
    const clear = current >= baseline * (1 - Math.max(2, pct - 5) / 100);
    if (raise && !this.lockedBaseline.has(m.id)) this.lockedBaseline.set(m.id, baseline);
    const dropPct = Math.round((1 - current / baseline) * 100);
    this.step(key, now, {
      raise,
      clear,
      onMs: 120_000,
      offMs: 60_000,
      title: "Hashrate dropped",
      message: `${m.name}: hashrate ${fmtHashrate(current)}, ${dropPct}% below its usual ${fmtHashrate(baseline)}`,
      recovered: `${m.name}: hashrate back to ${fmtHashrate(current)}`,
      priority: 4,
    });
    const slot = this.slots.get(key);
    if (!slot?.active && !slot?.pendingSince) this.lockedBaseline.delete(m.id);
  }

  /** Optional extended GPU & miner health rules (VRAM temp, stalled fan, rejected shares, H/W drop). */
  private checkExtendedHealth(m: Watched, now: number): void {
    const rules = this.d.state.config.alerts;
    const unit = this.d.state.config.tempUnit;

    if (rules.maxMemTempC != null) {
      const key = `memtemp:${m.id}`;
      const memTempC = maxTemp(m.gpus.map((g) => g.memTempC ?? null));
      if (m.suppressed || !m.fresh || memTempC == null) {
        this.silentClear(key);
      } else {
        const t = formatTemp(memTempC, unit);
        this.step(key, now, {
          raise: memTempC >= rules.maxMemTempC,
          clear: memTempC <= rules.maxMemTempC - 3,
          onMs: 30_000,
          offMs: 30_000,
          title: "High GPU memory temperature",
          message: `${m.name}: VRAM at ${t} (alert at ${formatTemp(rules.maxMemTempC, unit)})`,
          recovered: `${m.name}: VRAM back to ${t}`,
          priority: 4,
        });
      }
    }

    if (rules.minFanPct != null) {
      const key = `fan:${m.id}`;
      if (m.suppressed || !m.fresh) {
        this.silentClear(key);
      } else {
        const stalled = m.gpus.find(
          (g) => g.fanPct != null && g.tempC != null && g.tempC >= 60 && g.fanPct < rules.minFanPct!,
        );
        const healthy = m.gpus.every(
          (g) => g.fanPct == null || g.tempC == null || g.tempC < 57 || g.fanPct >= rules.minFanPct! + 5,
        );
        this.step(key, now, {
          raise: stalled != null,
          clear: healthy,
          onMs: 30_000,
          offMs: 30_000,
          title: "GPU fan stalled / low",
          message: stalled
            ? `${m.name} GPU ${stalled.index}: fan ${Math.round(stalled.fanPct!)}% (< ${rules.minFanPct}%) at ${formatTemp(stalled.tempC!, unit)}`
            : `${m.name}: GPU fan low`,
          recovered: `${m.name}: GPU fan back to normal`,
          priority: 5,
        });
      }
    }

    if (rules.maxRejectedPct != null) {
      const key = `rejected:${m.id}`;
      const total = m.miner ? m.miner.accepted + m.miner.rejected : 0;
      if (m.suppressed || !m.fresh || !m.miner || total < 20) {
        this.silentClear(key);
      } else {
        const rejPct = (m.miner.rejected / total) * 100;
        this.step(key, now, {
          raise: rejPct >= rules.maxRejectedPct,
          clear: rejPct <= Math.max(0.5, rules.maxRejectedPct - 1),
          onMs: 60_000,
          offMs: 60_000,
          title: "High rejected shares",
          message: `${m.name}: rejected shares ${rejPct.toFixed(1)}% (${m.miner.rejected}/${total})`,
          recovered: `${m.name}: rejected share rate back to ${rejPct.toFixed(1)}%`,
          priority: 4,
        });
      }
    }

    if (rules.efficiencyDropPct != null) {
      const key = `efficiency:${m.id}`;
      const eff = m.hashrate != null && m.watts != null && m.watts > 0 ? m.hashrate / m.watts : null;
      if (m.suppressed || !m.fresh || eff == null || eff <= 0) {
        this.effSamples.delete(m.id);
        this.lockedEffBaseline.delete(m.id);
        this.silentClear(key);
      } else {
        let buf = this.effSamples.get(m.id);
        if (!buf || buf.profile !== m.profile) {
          buf = { profile: m.profile, points: [] };
          this.effSamples.set(m.id, buf);
          this.lockedEffBaseline.delete(m.id);
          this.silentClear(key);
        }
        const last = buf.points.at(-1);
        if (!last || now - last.t >= SAMPLE_MS) buf.points.push({ t: now, e: eff });
        while (buf.points.length && buf.points[0]!.t < now - BASELINE_MS) buf.points.shift();
        this.touched.add(key);
        if (now - buf.points[0]!.t >= WARMUP_MS) {
          const recent = buf.points.filter((p) => p.t >= now - 60_000).map((p) => p.e);
          const older = buf.points.filter((p) => p.t <= now - 120_000).map((p) => p.e);
          if (recent.length && older.length) {
            const baseline = this.lockedEffBaseline.get(m.id) ?? median(older);
            if (baseline > 0) {
              const current = mean(recent);
              const pct = rules.efficiencyDropPct;
              const raise = current <= baseline * (1 - pct / 100);
              const clear = current >= baseline * (1 - Math.max(2, pct - 5) / 100);
              if (raise && !this.lockedEffBaseline.has(m.id)) this.lockedEffBaseline.set(m.id, baseline);
              const dropPct = Math.round((1 - current / baseline) * 100);
              this.step(key, now, {
                raise,
                clear,
                onMs: 120_000,
                offMs: 60_000,
                title: "Efficiency degraded",
                message: `${m.name}: efficiency (H/W) degraded ${dropPct}%`,
                recovered: `${m.name}: efficiency (H/W) recovered`,
                priority: 4,
              });
              const slot = this.slots.get(key);
              if (!slot?.active && !slot?.pendingSince) this.lockedEffBaseline.delete(m.id);
            }
          }
        }
      }
    }
  }

  /**
   * Each machine has a "last known good" time: its latest pool share, the moment it was seen
   * hashing while the pool API was down, a deliberate stop/pause, or first sight. It is offline
   * once that is older than the limit and it isn't working now. "Unknown" (pool API down and the
   * agent unreachable) neither raises nor clears.
   */
  private checkOffline(machines: Watched[], now: number): void {
    const { state } = this.d;
    const c = state.config;
    const minutes = c.alerts.workerOfflineMinutes;
    const limitMs = minutes * 60_000;
    const poolHealthy = state.pool.error == null && now - state.pool.updatedAt < POOL_FRESH_MS;
    const workers = new Map(state.pool.workers.map((w) => [w.name, w]));
    const shareFresh = (worker: string | null) => {
      const w = worker ? workers.get(worker) : undefined;
      return w != null && w.online && w.lastShareAt != null && now - w.lastShareAt.getTime() < limitMs;
    };
    const goodAt = (okKey: string, t: number) => this.okAt.set(okKey, Math.max(this.okAt.get(okKey) ?? t, t));
    const lastShare = (worker: string | null) =>
      worker ? workers.get(worker)?.lastShareAt?.getTime() : undefined;

    for (const m of machines) {
      const key = `offline:${m.id}`;
      this.okAt.set(m.id, this.okAt.get(m.id) ?? now); // first sight (incl. a newly paired agent)
      if (m.suppressed) {
        this.okAt.set(m.id, now);
        this.silentClear(key);
        continue;
      }
      const hashing = m.fresh && m.hashrate != null && m.hashrate > 0;
      const share = lastShare(m.worker);
      if (poolHealthy && share != null) goodAt(m.id, share);
      if (!poolHealthy && hashing) goodAt(m.id, now);
      let working: boolean | null;
      let why: string;
      if (m.fresh && !hashing) {
        // The miner's own API says it isn't hashing, but fresh pool shares prove otherwise
        // (e.g. its API port is wrong or blocked).
        working = poolHealthy && shareFresh(m.worker);
        why = `miner not running for ${minutes} min`;
      } else if (poolHealthy) {
        working = shareFresh(m.worker);
        why = m.fresh
          ? `no shares at the pool for ${minutes} min`
          : m.local
            ? `no readings from the miner and no shares at the pool for ${minutes} min`
            : `not reachable and no shares at the pool for ${minutes} min`;
      } else {
        working = null; // can't confirm shares: never raise or clear on a pool API outage
        why = "";
      }
      this.verdict(key, m.id, working, now, limitMs, {
        title: "Rig offline",
        message: `${m.name}: ${why}`,
        recovered: `${m.name}: back online`,
      });
    }

    // Pool workers not belonging to any machine here (e.g. a rig without an agent).
    const ours = new Set<string>(machines.map((m) => m.worker).filter((w): w is string => w != null));
    for (const p of Object.values(c.machine.profiles)) ours.add(p.worker);
    for (const ag of c.agents) ours.add(ag.name);
    for (const w of state.pool.workers) if (w.online && !ours.has(w.name)) this.poolOnly.add(w.name);
    for (const name of [...this.poolOnly]) {
      if (ours.has(name)) {
        this.poolOnly.delete(name);
        this.okAt.delete(`pool:${name}`);
        continue;
      }
      this.okAt.set(`pool:${name}`, this.okAt.get(`pool:${name}`) ?? now);
      const share = lastShare(name);
      if (poolHealthy && share != null) goodAt(`pool:${name}`, share);
      this.verdict(
        `offline:pool:${name}`,
        `pool:${name}`,
        poolHealthy ? shareFresh(name) : null,
        now,
        limitMs,
        {
          title: "Worker offline",
          message: `Worker ${name}: no shares at the pool for ${minutes} min`,
          recovered: `Worker ${name}: back online`,
        },
      );
    }
  }

  private verdict(
    key: string,
    okKey: string,
    working: boolean | null,
    now: number,
    limitMs: number,
    text: { title: string; message: string; recovered: string },
  ): void {
    const down = working === false && now - this.okAt.get(okKey)! >= limitMs;
    this.step(key, now, { ...text, raise: down, clear: working === true, onMs: 0, offMs: 0, priority: 4 });
  }

  private checkPrice(now: number): void {
    const q = this.d.state.price.quote;
    if (!q || q.price <= 0 || q.change24h == null || now - q.at.getTime() > QUOTE_FRESH_MS) {
      this.silentClear("price"); // no trustworthy quote: drop it rather than keep a stale alert
      return;
    }
    const pct = this.d.state.config.alerts.priceMovePct;
    const abs = Math.abs(q.change24h) * 100;
    const dir = q.change24h >= 0 ? "up" : "down";
    this.step("price", now, {
      raise: abs >= pct,
      clear: abs <= Math.max(1, pct - 2),
      onMs: 60_000,
      offMs: 60_000,
      title: "Price moved",
      message: `${q.symbol} ${dir} ${abs.toFixed(1)}% in 24 h (now ${q.price.toFixed(4)})`,
      recovered: `${q.symbol} 24 h move back to ${dir === "up" ? "+" : "-"}${abs.toFixed(1)}%`,
      priority: 3,
    });
  }

  // ---------------------------------------------------------------- state machine
  private slot(key: string): Slot {
    let s = this.slots.get(key);
    if (!s) {
      s = {
        active: false,
        pendingSince: null,
        clearSince: null,
        message: "",
        lastNotifiedAt: -Infinity,
        notified: false,
      };
      this.slots.set(key, s);
    }
    return s;
  }

  private step(key: string, now: number, r: Rule): void {
    this.touched.add(key);
    const s = this.slot(key);
    const cooldown = this.d.cooldownMs ?? 30 * 60_000;
    if (!s.active) {
      s.clearSince = null;
      if (!r.raise) {
        s.pendingSince = null;
        return;
      }
      s.pendingSince ??= now;
      if (now - s.pendingSince < r.onMs) return;
      s.active = true;
      s.pendingSince = null;
      s.message = r.message;
      this.d.state.log(`alert: ${r.message}`);
      if (now - s.lastNotifiedAt >= cooldown) {
        this.d.notify?.(r.title, r.message, r.priority);
        s.lastNotifiedAt = now;
        s.notified = true;
      } else {
        s.notified = false;
      }
      return;
    }
    if (r.raise || !r.clear) {
      // Still bad, or in the hysteresis band / unknown: keep it, and keep the panel text current.
      s.clearSince = null;
      if (r.raise) s.message = r.message;
      return;
    }
    s.clearSince ??= now;
    if (now - s.clearSince < r.offMs) return;
    s.active = false;
    s.clearSince = null;
    this.d.state.log(`alert cleared: ${r.recovered}`);
    if (s.notified) this.d.notify?.(`${r.title}: recovered`, r.recovered, 3);
    s.notified = false;
  }

  /** The user stopped/paused the machine, or it switched profile: drop the alert without a ping. */
  private silentClear(key: string): void {
    this.touched.add(key);
    const s = this.slots.get(key);
    if (!s) return;
    s.active = false;
    s.pendingSince = null;
    s.clearSince = null;
    s.notified = false;
  }
}

function maxTemp(temps: Array<number | null>): number | null {
  const t = temps.filter((x): x is number => x != null);
  return t.length ? Math.max(...t) : null;
}

export interface AlertEvaluatorDeps {
  state: State;
  notify?: (title: string, message: string, priority: 3 | 4 | 5) => void;
  cooldownMs?: number;
}

/**
 * Lightweight immediate-evaluation alert checker (kept for backwards compatibility;
 * the daemon runtime uses {@link AlertChecker} with hysteresis and recovery notifications).
 */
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
        const agPaused = Boolean(
          ag.userStopped || ag.autoStopped || ag.pausedUntil != null || ag.busy || ag.tune?.running,
        );
        const agWatts =
          ag.wallWatts ??
          ag.gpus.reduce<number | null>((acc, g) => (g.watts != null ? (acc ?? 0) + g.watts : acc), null);
        checkMachineHealth(ag.name, ag.activeProfile, ag.miner, agWatts, agPaused);
      }
    }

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
