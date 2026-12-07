import { describe, expect, it, vi } from "vitest";
import type { WorkerStats } from "@minerdeck/core";
import { AlertChecker } from "../src/alerts.js";
import { State, type AgentReport } from "../src/state.js";
import { TH, testConfig } from "./helpers.js";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const FP = Array.from({ length: 32 }, () => "AB").join(":");

function setup(opts: { tempUnit?: "C" | "F"; tuning?: boolean } = {}) {
  const cfg = testConfig({
    agents: [{ name: "laptop", url: "https://100.80.1.9:8421", certFingerprint: FP }],
  });
  if (opts.tempUnit) cfg.tempUnit = opts.tempUnit;
  const state = new State(cfg);
  state.local.activeProfile = "tuned";
  state.local.miner = { miner: "krig", hashrate: 120 * TH, accepted: 10, rejected: 0, stale: 0 };
  state.local.gpus = [{ index: 0, name: "RTX 5070", watts: 215, tempC: 67 }];
  const notify = vi.fn();
  const checker = new AlertChecker({ state, notify, tuning: () => opts.tuning ?? false });
  // Like the daemon: the local collector refreshes this PC's readings every couple of seconds.
  const collector = { running: true };
  const tick = checker.tick.bind(checker);
  checker.tick = (now = Date.now()) => {
    if (collector.running) state.local.updatedAt = now;
    tick(now);
  };
  /** Notifications with this title, as [title, message, priority]. */
  const sent = (title: string) => notify.mock.calls.filter((c) => c[0] === title);
  return { state, notify, checker, sent, collector };
}

function laptop(now: number, over: Partial<AgentReport> = {}): AgentReport {
  return {
    name: "laptop",
    worker: "laptop",
    miner: { miner: "krig", hashrate: 60 * TH, accepted: 5, rejected: 0, stale: 0 },
    devFee: 0,
    gpus: [{ index: 0, name: "RTX 4060 Laptop", watts: 86, tempC: 71.2 }],
    profiles: { default: "KRig stock" },
    activeProfile: "default",
    busy: null,
    seenAt: now,
    ...over,
  };
}

function worker(name: string, lastShareAt: number, online = true): WorkerStats {
  return {
    name,
    online,
    hashrate30m: 100 * TH,
    hashrate3h: 100 * TH,
    hashrate24h: 100 * TH,
    valid: 10,
    stale: 0,
    invalid: 0,
    lastShareAt: new Date(lastShareAt),
  };
}

/** Run the checker every 2 s (like the daemon) from `from` to `to`, calling `each` first. */
function run(checker: AlertChecker, from: number, to: number, each?: (now: number) => void) {
  for (let now = from; now <= to; now += 2_000) {
    each?.(now);
    checker.tick(now);
  }
}

describe("AlertChecker", () => {
  it("alerts on a hot GPU after 30 s, on this PC and on the laptop, and reports recovery", () => {
    const { state, checker, sent } = setup();
    const t = T0 + 5 * MIN;
    state.local.gpus[0]!.tempC = 82;
    state.agents.set("laptop", laptop(t, { gpus: [{ index: 0, name: "4060", watts: 86, tempC: 84.6 }] }));
    checker.tick(t);
    checker.tick(t + 20_000);
    expect(sent("GPU running hot")).toHaveLength(0); // a short spike isn't an alert
    state.agents.set(
      "laptop",
      laptop(t + 31_000, { gpus: [{ index: 0, name: "4060", watts: 86, tempC: 84.6 }] }),
    );
    checker.tick(t + 31_000);
    expect(sent("GPU running hot").map((c) => [c[1], c[2]])).toEqual([
      ["desktop: GPU at 82°C (alert at 80°C)", 4],
      ["laptop: GPU at 85°C (alert at 80°C)", 4],
    ]);
    expect(state.alerts).toHaveLength(2);

    // 78 °C is inside the 3 °C band: still active. 77 °C for 30 s clears it.
    state.local.gpus[0]!.tempC = 78;
    checker.tick(t + 60_000);
    expect(state.alerts.some((a) => a.startsWith("desktop"))).toBe(true);
    state.local.gpus[0]!.tempC = 77;
    checker.tick(t + 62_000);
    checker.tick(t + 93_000);
    expect(state.alerts.some((a) => a.startsWith("desktop"))).toBe(false);
    expect(sent("GPU running hot: recovered")).toEqual([
      ["GPU running hot: recovered", "desktop: GPU back to 77°C", 3],
    ]);
  });

  it("words temperatures in °F when the user picked Fahrenheit", () => {
    const { state, checker, sent } = setup({ tempUnit: "F" });
    state.local.gpus[0]!.tempC = 82;
    checker.tick(T0);
    checker.tick(T0 + 31_000);
    expect(sent("GPU running hot")[0]![1]).toBe("desktop: GPU at 180°F (alert at 176°F)");
  });

  it("skips machines the user stopped, paused or is tuning, and clears their alerts silently", () => {
    const { state, checker, notify, sent } = setup();
    state.local.gpus[0]!.tempC = 85;
    checker.tick(T0);
    checker.tick(T0 + 31_000);
    expect(sent("GPU running hot")).toHaveLength(1);
    state.userStopped = true;
    checker.tick(T0 + 33_000);
    expect(state.alerts).toEqual([]);
    expect(sent("GPU running hot: recovered")).toHaveLength(0);

    notify.mockClear();
    const tuning = setup({ tuning: true });
    tuning.state.local.gpus[0]!.tempC = 85;
    run(tuning.checker, T0, T0 + 60_000);
    expect(tuning.sent("GPU running hot")).toHaveLength(0);

    const paused = setup();
    paused.state.agents.set("laptop", laptop(T0, { pausedUntil: T0 + 60 * MIN, miner: null }));
    run(paused.checker, T0, T0 + 20 * MIN, (now) => {
      paused.state.agents.get("laptop")!.seenAt = now;
    });
    expect(paused.state.alerts.some((a) => a.startsWith("laptop"))).toBe(false);
  });

  it("alerts when hashrate stays well below the machine's own recent level, and recovers", () => {
    const { state, checker, sent } = setup();
    let hr = 120 * TH;
    const tick = () => {
      state.local.miner!.hashrate = hr;
    };
    run(checker, T0, T0 + 8 * MIN, tick);
    hr = 90 * TH; // -25 %
    run(checker, T0 + 8 * MIN + 2_000, T0 + 9 * MIN, tick);
    expect(sent("Hashrate dropped")).toHaveLength(0); // not yet sustained 2 min
    run(checker, T0 + 9 * MIN + 2_000, T0 + 12 * MIN, tick);
    expect(sent("Hashrate dropped").map((c) => [c[1], c[2]])).toEqual([
      ["desktop: hashrate 90.0 TH/s, 25% below its usual 120.0 TH/s", 4],
    ]);
    // A lasting drop doesn't become the new normal.
    run(checker, T0 + 12 * MIN + 2_000, T0 + 30 * MIN, tick);
    expect(sent("Hashrate dropped: recovered")).toHaveLength(0);
    hr = 119 * TH;
    run(checker, T0 + 30 * MIN + 2_000, T0 + 32 * MIN, tick);
    expect(sent("Hashrate dropped: recovered")).toHaveLength(1);
    expect(state.alerts.some((a) => a.includes("hashrate"))).toBe(false);
  });

  it("treats a profile switch as a new baseline, not a drop", () => {
    const { state, checker, sent } = setup();
    run(checker, T0, T0 + 8 * MIN);
    state.local.activeProfile = "stock";
    state.local.miner!.hashrate = 80 * TH;
    run(checker, T0 + 8 * MIN + 2_000, T0 + 20 * MIN);
    expect(sent("Hashrate dropped")).toHaveLength(0);
  });

  it("flags the laptop offline only when it's unreachable AND the pool gets no shares from it", () => {
    const { state, checker, sent } = setup();
    // Laptop reported once, then went quiet. The pool still sees fresh shares for 20 min.
    state.agents.set("laptop", laptop(T0));
    const healthyPool = (now: number, laptopShareAt: number) => {
      state.pool.error = null;
      state.pool.updatedAt = now;
      state.pool.workers = [worker("rtx5070-krig", now), worker("laptop", laptopShareAt)];
    };
    run(checker, T0, T0 + 20 * MIN, (now) => healthyPool(now, now));
    expect(sent("Rig offline")).toHaveLength(0); // LAN hiccup, but still mining

    // Now the pool stops seeing its shares too.
    const lastShare = T0 + 20 * MIN;
    run(checker, T0 + 20 * MIN + 2_000, T0 + 36 * MIN, (now) => healthyPool(now, lastShare));
    expect(sent("Rig offline").map((c) => c[1])).toEqual([
      "laptop: not reachable and no shares at the pool for 15 min",
    ]);

    // It comes back.
    run(checker, T0 + 36 * MIN + 2_000, T0 + 37 * MIN, (now) => {
      healthyPool(now, now);
      state.agents.set("laptop", laptop(now));
    });
    expect(sent("Rig offline: recovered").map((c) => c[1])).toEqual(["laptop: back online"]);
  });

  it("never calls a rig offline (or recovered) because the pool API is down", () => {
    const { state, checker, sent } = setup();
    // Laptop unreachable for 20 min while the pool API errors: status unknown, no alert.
    state.agents.set("laptop", laptop(T0));
    state.pool.error = "timeout";
    run(checker, T0, T0 + 20 * MIN);
    expect(sent("Rig offline")).toHaveLength(0);

    // The pool comes back and shows the laptop's shares stopped: now it's a real alert.
    state.pool.error = null;
    run(checker, T0 + 20 * MIN + 2_000, T0 + 21 * MIN, (now) => {
      state.pool.updatedAt = now;
      state.pool.workers = [worker("rtx5070-krig", now), worker("laptop", T0)];
    });
    expect(sent("Rig offline")).toHaveLength(1);
    // Pool API fails again: no false "back online".
    state.pool.error = "timeout";
    run(checker, T0 + 21 * MIN + 2_000, T0 + 25 * MIN);
    expect(sent("Rig offline: recovered")).toHaveLength(0);
    expect(state.alerts.some((a) => a.startsWith("laptop"))).toBe(true);
  });

  it("doesn't flag a laptop that was stopped and then shut, a resumed rig, or a newly paired one", () => {
    const pool = (state: State, now: number, shares: Record<string, number>) => {
      state.pool.error = null;
      state.pool.updatedAt = now;
      state.pool.workers = Object.entries(shares).map(([n, t]) => worker(n, t));
    };
    // Stopped on purpose, then the lid closed: last report says userStopped.
    const a = setup();
    a.state.agents.set("laptop", laptop(T0, { userStopped: true, miner: null }));
    run(a.checker, T0, T0 + 30 * MIN, (now) =>
      pool(a.state, now, { "rtx5070-krig": now, laptop: T0 - 60 * MIN }),
    );
    expect(a.sent("Rig offline")).toHaveLength(0);

    // This PC stopped for an hour, then resumed: its old last share doesn't count against it.
    const b = setup();
    b.state.userStopped = true;
    run(b.checker, T0, T0 + 60 * MIN, (now) => pool(b.state, now, { "rtx5070-krig": T0, laptop: now }));
    b.state.userStopped = false;
    run(b.checker, T0 + 60 * MIN + 2_000, T0 + 70 * MIN, (now) =>
      pool(b.state, now, { "rtx5070-krig": T0, laptop: now }),
    );
    expect(b.sent("Rig offline").filter((c) => String(c[1]).startsWith("desktop"))).toHaveLength(0);
    run(b.checker, T0 + 70 * MIN + 2_000, T0 + 76 * MIN, (now) =>
      pool(b.state, now, { "rtx5070-krig": T0, laptop: now }),
    );
    expect(b.sent("Rig offline").map((c) => c[1])).toEqual(["desktop: no shares at the pool for 15 min"]);

    // A laptop paired an hour after the dashboard started gets the full 15 min from first sight.
    const c = setup();
    c.state.config = { ...c.state.config, agents: [] };
    run(c.checker, T0, T0 + 60 * MIN, (now) => pool(c.state, now, { "rtx5070-krig": now }));
    c.state.config = {
      ...c.state.config,
      agents: [{ name: "laptop", url: "https://100.80.1.9:8421", certFingerprint: FP }],
    };
    run(c.checker, T0 + 60 * MIN + 2_000, T0 + 61 * MIN, (now) =>
      pool(c.state, now, { "rtx5070-krig": now }),
    );
    expect(c.sent("Rig offline")).toHaveLength(0);
  });

  it("drops an unpaired agent's alerts from the panel", () => {
    const { state, checker } = setup();
    state.agents.set("laptop", laptop(T0, { gpus: [{ index: 0, name: "4060", watts: 86, tempC: 90 }] }));
    checker.tick(T0);
    state.agents.get("laptop")!.seenAt = T0 + 31_000;
    checker.tick(T0 + 31_000);
    expect(state.alerts.some((a) => a.startsWith("laptop"))).toBe(true);
    state.config = { ...state.config, agents: [] };
    checker.tick(T0 + 33_000);
    expect(state.alerts).toEqual([]);
  });

  it("treats a miner stuck at 0 H/s as a 100% hashrate drop", () => {
    const { state, checker, sent } = setup();
    run(checker, T0, T0 + 8 * MIN);
    state.local.miner!.hashrate = 0;
    run(checker, T0 + 8 * MIN + 2_000, T0 + 12 * MIN);
    expect(sent("Hashrate dropped").map((c) => c[1])).toEqual([
      "desktop: hashrate 0.0 H/s, 100% below its usual 120.0 TH/s",
    ]);
  });

  it("watches pool-only workers seen online, and stops once one gets paired", () => {
    const { state, checker, sent } = setup();
    const pool = (now: number, rigShare: number) => {
      state.pool.error = null;
      state.pool.updatedAt = now;
      state.pool.workers = [
        worker("rtx5070-krig", now),
        worker("laptop", now),
        worker("garage-rig", rigShare, now - rigShare < 15 * MIN),
      ];
    };
    run(checker, T0, T0 + 5 * MIN, (now) => {
      pool(now, now);
      state.agents.set("laptop", laptop(now));
    });
    run(checker, T0 + 5 * MIN + 2_000, T0 + 21 * MIN, (now) => {
      pool(now, T0 + 5 * MIN);
      state.agents.set("laptop", laptop(now));
    });
    expect(sent("Worker offline").map((c) => c[1])).toEqual([
      "Worker garage-rig: no shares at the pool for 15 min",
    ]);
    // Pairing it as an agent hands it over to the per-machine checks: the pool-only entry goes.
    state.config = {
      ...state.config,
      agents: [
        ...state.config.agents,
        { name: "garage-rig", url: "https://10.0.0.7:8421", certFingerprint: FP },
      ],
    };
    checker.tick(T0 + 21 * MIN + 2_000);
    expect(state.alerts.some((a) => a.startsWith("Worker garage-rig"))).toBe(false);
  });

  it("alerts on a big 24 h price move after 60 s, with hysteresis", () => {
    const { state, checker, sent } = setup();
    const quote = (change24h: number, at: number) => {
      state.price.quote = {
        symbol: "PEARL-USD",
        price: 1.5,
        change24h,
        at: new Date(at),
        source: "coinbase",
      };
    };
    quote(-0.12, T0);
    checker.tick(T0);
    checker.tick(T0 + 30_000);
    expect(sent("Price moved")).toHaveLength(0);
    quote(-0.12, T0 + 61_000);
    checker.tick(T0 + 61_000);
    expect(sent("Price moved").map((c) => [c[1], c[2]])).toEqual([
      ["PEARL-USD down 12.0% in 24 h (now 1.5000)", 3],
    ]);
    quote(-0.09, T0 + 120_000);
    checker.tick(T0 + 120_000);
    checker.tick(T0 + 200_000);
    expect(state.alerts.some((a) => a.startsWith("PEARL-USD"))).toBe(true); // inside the band
    quote(-0.075, T0 + 210_000);
    checker.tick(T0 + 210_000);
    checker.tick(T0 + 280_000);
    expect(state.alerts.some((a) => a.startsWith("PEARL-USD"))).toBe(false);
  });

  it("keeps the panel live but doesn't re-notify a flapping alert within the cooldown", () => {
    const { state, checker, sent } = setup();
    const flap = (start: number) => {
      state.local.gpus[0]!.tempC = 85;
      checker.tick(start);
      checker.tick(start + 31_000);
      expect(state.alerts).toEqual(["desktop: GPU at 85°C (alert at 80°C)"]); // on the panel every time
      state.local.gpus[0]!.tempC = 70;
      checker.tick(start + 33_000);
      checker.tick(start + 64_000);
    };
    flap(T0);
    flap(T0 + 5 * MIN);
    expect(sent("GPU running hot")).toHaveLength(1);
    expect(sent("GPU running hot: recovered")).toHaveLength(1); // only for the one we announced
    flap(T0 + 40 * MIN);
    expect(sent("GPU running hot")).toHaveLength(2);
  });

  it("only pushes a dashboard update when the alert list changes", () => {
    const { state, checker } = setup();
    let changes = 0;
    let logged = 0;
    state.on("change", () => changes++);
    state.on("event", () => logged++); // state.log() also emits "change"
    const listPushes = () => changes - logged;
    state.local.gpus[0]!.tempC = 85;
    checker.tick(T0);
    expect(listPushes()).toBe(0);
    checker.tick(T0 + 31_000);
    expect(state.alerts).toEqual(["desktop: GPU at 85°C (alert at 80°C)"]);
    expect(listPushes()).toBe(1);
    checker.tick(T0 + 33_000);
    checker.tick(T0 + 35_000);
    expect(listPushes()).toBe(1);
  });

  it("warns about a hot GPU even when the miner isn't reporting (e.g. it crashed)", () => {
    const { state, checker, sent } = setup();
    state.local.miner = null;
    state.local.gpus[0]!.tempC = 86;
    run(checker, T0, T0 + 40_000);
    expect(sent("GPU running hot")).toHaveLength(1);
  });

  it("stops trusting this PC's readings when the local collector stalls", () => {
    const { state, checker, sent, collector } = setup();
    collector.running = false;
    state.local.updatedAt = T0 - 5 * MIN; // last good read, now old
    state.local.gpus[0]!.tempC = 90;
    run(checker, T0, T0 + 2 * MIN);
    expect(sent("GPU running hot")).toHaveLength(0);
    collector.running = true;
    run(checker, T0 + 2 * MIN, T0 + 3 * MIN);
    expect(sent("GPU running hot")).toHaveLength(1);
  });

  it("keeps this PC and an agent with the same name apart", () => {
    const { state, checker, sent } = setup();
    state.config.agents = [{ name: "desktop", url: "https://100.80.1.9:8421", certFingerprint: FP }];
    state.local.gpus[0]!.tempC = 85;
    // The agent named "desktop" is cool; it must not clear or reset this PC's alert.
    run(checker, T0, T0 + 2 * MIN, (now) => state.agents.set("desktop", laptop(now, { name: "desktop" })));
    expect(sent("GPU running hot")).toHaveLength(1);
    expect(sent("GPU running hot: recovered")).toHaveLength(0);
    expect(state.alerts).toEqual(["desktop: GPU at 85°C (alert at 80°C)"]);
  });

  it("clears an offline alert when pool shares resume, even if the miner's API still says nothing", () => {
    const { state, checker, sent } = setup();
    state.agents.set("laptop", laptop(T0, { miner: null }));
    let lastShare = T0 - 30 * MIN;
    run(checker, T0, T0 + 20 * MIN, (now) => {
      state.agents.get("laptop")!.seenAt = now;
      state.pool.updatedAt = now;
      state.pool.workers = [worker("laptop", lastShare)];
    });
    expect(sent("Rig offline").filter((c) => String(c[1]).startsWith("laptop:"))).toHaveLength(1);
    run(checker, T0 + 20 * MIN, T0 + 21 * MIN, (now) => {
      lastShare = now;
      state.agents.get("laptop")!.seenAt = now;
      state.pool.updatedAt = now;
      state.pool.workers = [worker("laptop", lastShare)];
    });
    expect(sent("Rig offline: recovered").map((c) => c[1])).toContain("laptop: back online");
  });
});
