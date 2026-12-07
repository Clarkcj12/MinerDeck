/**
 * Prometheus text exposition (format 0.0.4) for `GET /metrics`, hand-written (zero deps).
 *
 * Conventions: base units (hashes per second, watts, celsius, hertz, seconds, ratios 0–1);
 * temperatures are always °C whatever `tempUnit` says (Grafana converts for display); money is in
 * the configured currency with a `currency` label. Unknown or stale values are omitted, never
 * faked as 0. No wallet addresses or free-text reasons are ever used as labels.
 */
import type { GpuReading, MinerStats } from "@minerdeck/core";
import { isAgentFresh, type State } from "./state.js";
import { VERSION } from "./version.js";

type Labels = Record<string, string>;

function escapeLabel(v: string): string {
  return v
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n|\r/g, "\\n");
}

function fmtValue(v: number): string {
  return Object.is(v, -0) ? "0" : String(v);
}

/** Collects samples per metric family and renders them with one HELP/TYPE header each. */
export class Exposition {
  private families = new Map<string, { type: string; help: string; samples: Map<string, string> }>();

  add(
    name: string,
    type: "gauge" | "counter",
    help: string,
    labels: Labels,
    value: number | null | undefined,
  ): void {
    if (value == null || !Number.isFinite(value)) return;
    let fam = this.families.get(name);
    if (!fam) {
      fam = { type, help, samples: new Map() };
      this.families.set(name, fam);
    }
    const keys = Object.keys(labels);
    const lbl = keys.length ? `{${keys.map((k) => `${k}="${escapeLabel(labels[k]!)}"`).join(",")}}` : "";
    // Prometheus rejects a whole scrape on a duplicate series, so the first one wins.
    const key = `${name}${lbl}`;
    if (!fam.samples.has(key)) fam.samples.set(key, `${key} ${fmtValue(value)}`);
  }

  text(): string {
    let out = "";
    for (const [name, f] of this.families) {
      out += `# HELP ${name} ${f.help.replace(/\\/g, "\\\\").replace(/\r?\n|\r/g, "\\n")}\n`;
      out += `# TYPE ${name} ${f.type}\n`;
      out += [...f.samples.values()].join("\n") + "\n";
    }
    return out;
  }
}

const flag = (b: boolean) => (b ? 1 : 0);

export function renderMetrics(state: State, now = new Date()): string {
  const m = new Exposition();
  const snap = state.snapshot(now);
  const c = state.config;
  const coin = c.coin;
  const currency = c.currency.toUpperCase();
  const t = now.getTime();

  // Gate pool & price exports on the latest poll status so cached data never looks fresh after failure.
  const poolOk = state.pool.error == null;
  const priceOk = state.price.error == null;
  const net = poolOk ? snap.network : null;
  const acct = poolOk ? snap.account : null;
  const q = priceOk ? snap.price : null;

  m.add(
    "minerdeck_build_info",
    "gauge",
    "MinerDeck build information.",
    { version: VERSION, node_version: process.version },
    1,
  );

  // ---- machines: up for every known machine (so `== 0` alert rules can fire), then live values
  const local = c.machine.name;
  const machineUp = "1 if the machine is reachable and its miner is running.";
  const coveredWorkers = new Set<string>();
  const localWorker = c.machine.profiles[state.local.activeProfile ?? ""]?.worker ?? null;
  if (state.local.miner && localWorker) coveredWorkers.add(localWorker);

  m.add(
    "minerdeck_machine_up",
    "gauge",
    machineUp,
    { machine: local, source: "local" },
    flag(state.local.miner != null),
  );
  const liveAgents: Array<{ name: string; miner: MinerStats | null; gpus: GpuReading[] }> = [];
  const agentNames = [...new Set([...c.agents.map((a) => a.name), ...state.agents.keys()])];
  for (const name of agentNames) {
    const r = state.agents.get(name);
    const fresh = r != null && isAgentFresh(r.seenAt, t);
    m.add(
      "minerdeck_machine_up",
      "gauge",
      machineUp,
      { machine: name, source: "agent" },
      flag(fresh && r.miner != null),
    );
    if (fresh) {
      liveAgents.push({ name, miner: r.miner, gpus: r.gpus });
      if (r.miner && r.worker) coveredWorkers.add(r.worker);
    }
  }
  // Include both online and known offline pool-only workers when the pool poll succeeded so `== 0` alerts fire.
  if (poolOk) {
    for (const w of snap.workers) {
      if (coveredWorkers.has(w.name)) continue;
      m.add("minerdeck_machine_up", "gauge", machineUp, { machine: w.name, source: "pool" }, flag(w.online));
    }
  }

  // Omit pool-only machines from live metrics when the latest pool poll failed.
  const activeMachines = poolOk ? snap.machines : snap.machines.filter((mc) => mc.source !== "pool");

  for (const mc of activeMachines) {
    const base = { machine: mc.name, source: mc.source };
    m.add(
      "minerdeck_machine_hashrate_hashes_per_second",
      "gauge",
      "Current hashrate.",
      { ...base, coin },
      mc.hashrate,
    );
    m.add("minerdeck_machine_power_watts", "gauge", "Total GPU power draw.", base, mc.watts);
    m.add("minerdeck_machine_temperature_celsius", "gauge", "Hottest GPU temperature.", base, mc.tempC);
    if (net) {
      m.add(
        "minerdeck_machine_coins_per_day",
        "gauge",
        "Projected coins mined per day.",
        { ...base, coin },
        mc.coinsPerDay,
      );
      m.add(
        "minerdeck_machine_power_cost_per_day",
        "gauge",
        "Electricity cost per day.",
        { ...base, currency },
        mc.powerCostPerDay,
      );
      m.add(
        "minerdeck_machine_break_even_price",
        "gauge",
        "Coin price at which this machine breaks even.",
        { ...base, coin, currency },
        mc.breakEven,
      );
      if (q) {
        m.add(
          "minerdeck_machine_revenue_per_day",
          "gauge",
          "Projected revenue per day.",
          { ...base, coin, currency },
          mc.revenuePerDay,
        );
        m.add(
          "minerdeck_machine_profit_per_day",
          "gauge",
          "Projected profit per day (revenue minus power).",
          { ...base, coin, currency },
          mc.profitPerDay,
        );
      }
    }
  }

  // ---- GPUs and share counters: this PC and agents that reported within AGENT_FRESH_MS
  const rigs = [
    { name: local, source: "local", miner: state.local.miner, gpus: state.local.gpus },
    ...liveAgents.map((a) => ({ ...a, source: "agent" })),
  ];
  for (const rig of rigs) {
    for (const g of [...rig.gpus].sort((a, b) => a.index - b.index)) {
      const l = { machine: rig.name, source: rig.source, index: String(g.index), name: g.name };
      m.add("minerdeck_gpu_power_watts", "gauge", "GPU power draw.", l, g.watts);
      m.add("minerdeck_gpu_temperature_celsius", "gauge", "GPU core temperature.", l, g.tempC);
      m.add(
        "minerdeck_gpu_utilization_ratio",
        "gauge",
        "GPU utilization (0-1).",
        l,
        g.utilPct == null ? null : g.utilPct / 100,
      );
      m.add(
        "minerdeck_gpu_core_clock_hertz",
        "gauge",
        "GPU core clock.",
        l,
        g.coreMHz == null ? null : g.coreMHz * 1e6,
      );
      m.add(
        "minerdeck_gpu_memory_clock_hertz",
        "gauge",
        "GPU memory clock.",
        l,
        g.memMHz == null ? null : g.memMHz * 1e6,
      );
    }
    if (rig.miner) {
      // Counters reset when the miner restarts; rate()/increase() handle that.
      for (const status of ["accepted", "rejected", "stale"] as const)
        m.add(
          "minerdeck_miner_shares_total",
          "counter",
          "Shares reported by the miner since it started.",
          { machine: rig.name, source: rig.source, status },
          rig.miner[status],
        );
    }
  }

  // ---- pool
  m.add(
    "minerdeck_pool_scrape_ok",
    "gauge",
    "1 if the last pool API poll succeeded.",
    { coin },
    flag(poolOk && (state.pool.updatedAt > 0 || state.pool.network != null)),
  );
  if (net) {
    m.add(
      "minerdeck_pool_network_hashrate_hashes_per_second",
      "gauge",
      "Network hashrate.",
      { coin },
      net.hashrate,
    );
    m.add(
      "minerdeck_pool_network_block_time_seconds",
      "gauge",
      "Average time between blocks.",
      { coin },
      net.blockTimeSec,
    );
    m.add(
      "minerdeck_pool_network_block_reward_coins",
      "gauge",
      "Coins per block paid to miners.",
      { coin },
      net.blockReward,
    );
    m.add("minerdeck_pool_network_block_height", "gauge", "Current block height.", { coin }, net.height);
    m.add("minerdeck_pool_fee_ratio", "gauge", "Pool fee (0-1).", { coin }, net.poolFee);
  }
  if (acct) {
    m.add(
      "minerdeck_pool_balance_confirmed_coins",
      "gauge",
      "Confirmed (payable) pool balance.",
      { coin },
      acct.confirmed,
    );
    m.add(
      "minerdeck_pool_balance_pending_coins",
      "gauge",
      "Pending (maturing) pool balance.",
      { coin },
      acct.unconfirmed,
    );
    m.add(
      "minerdeck_pool_payout_threshold_coins",
      "gauge",
      "Minimum balance the pool pays out.",
      { coin },
      acct.payoutThreshold,
    );
    m.add(
      "minerdeck_pool_total_paid_coins",
      "gauge",
      "Total paid out by the pool.",
      { coin },
      acct.totalPaid,
    );
    const eta = snap.totals.payout.confirmedInHours;
    m.add(
      "minerdeck_pool_estimated_payout_seconds",
      "gauge",
      "Estimated time until the next payout.",
      { coin },
      eta == null ? null : eta * 3600,
    );
  }

  // ---- price and electricity
  if (q) {
    const l = { coin, currency };
    m.add("minerdeck_coin_price", "gauge", "Coin price.", l, q.price);
    m.add(
      "minerdeck_coin_price_change_24h_ratio",
      "gauge",
      "24 h price change as a fraction.",
      l,
      q.change24h,
    );
    m.add(
      "minerdeck_coin_price_timestamp_seconds",
      "gauge",
      "When the price was last updated (Unix time).",
      l,
      q.at.getTime() / 1000,
    );
  }
  m.add(
    "minerdeck_coin_price_live",
    "gauge",
    "1 if a current price comes from a live stream.",
    { coin, currency },
    flag(q != null && snap.priceLive),
  );
  m.add(
    "minerdeck_electricity_price_per_kwh",
    "gauge",
    "Configured electricity price per kWh.",
    { currency },
    snap.pricePerKwh,
  );

  // ---- fleet totals (heat credit and fleet break-even can't be rebuilt with sum())
  const tot = snap.totals;
  const sum = (xs: Array<number | null>) => {
    const v = xs.filter((x): x is number => x != null);
    return v.length ? v.reduce((a, b) => a + b, 0) : null;
  };
  m.add(
    "minerdeck_total_hashrate_hashes_per_second",
    "gauge",
    "Hashrate of all machines.",
    { coin },
    sum(activeMachines.map((x) => x.hashrate)),
  );
  m.add(
    "minerdeck_total_power_watts",
    "gauge",
    "Power draw of all machines that report it.",
    {},
    sum(activeMachines.map((x) => x.watts)),
  );
  // Only export fleet power-cost-derived metrics when every included machine reports power,
  // so pool-only workers with unknown wattage never undercount fleet power or overstate profit.
  const allPowerKnown = activeMachines.length > 0 && activeMachines.every((x) => x.powerCostPerDay != null);
  if (net) {
    m.add(
      "minerdeck_total_coins_per_day",
      "gauge",
      "Projected coins mined per day, all machines.",
      { coin },
      tot.coinsPerDay,
    );
    if (allPowerKnown) {
      m.add(
        "minerdeck_total_power_cost_per_day",
        "gauge",
        "Electricity cost per day, all machines.",
        { currency },
        tot.powerCostPerDay,
      );
      m.add(
        "minerdeck_total_heat_credit_per_day",
        "gauge",
        "Value of mining heat offsetting home heating, per day.",
        { currency },
        tot.heatCreditPerDay,
      );
      m.add(
        "minerdeck_total_break_even_price",
        "gauge",
        "Coin price at which all machines break even.",
        { coin, currency },
        tot.breakEven,
      );
    }
    if (q) {
      m.add(
        "minerdeck_total_revenue_per_day",
        "gauge",
        "Projected revenue per day, all machines.",
        { coin, currency },
        tot.revenuePerDay,
      );
      if (allPowerKnown) {
        m.add(
          "minerdeck_total_profit_per_day",
          "gauge",
          "Projected profit per day incl. heating credit.",
          { coin, currency },
          tot.profitPerDay,
        );
      }
    }
  }

  // ---- alerts and this daemon's state
  m.add("minerdeck_alerts_active", "gauge", "Number of active alerts.", {}, snap.alerts.length);
  m.add(
    "minerdeck_daemon_paused",
    "gauge",
    "1 if mining on this PC is paused.",
    {},
    flag(snap.pausedUntil != null && snap.pausedUntil > t),
  );
  m.add(
    "minerdeck_daemon_auto_stopped",
    "gauge",
    "1 if a guard stopped mining on this PC.",
    {},
    flag(snap.autoStopped),
  );
  m.add(
    "minerdeck_daemon_user_stopped",
    "gauge",
    "1 if the user stopped mining on this PC.",
    {},
    flag(snap.userStopped),
  );
  m.add(
    "minerdeck_daemon_busy",
    "gauge",
    "1 while this PC is switching profiles or otherwise busy.",
    {},
    flag(snap.busy != null),
  );

  return m.text();
}
