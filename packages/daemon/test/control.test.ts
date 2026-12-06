import { describe, expect, it, vi } from "vitest";
import { krig } from "@minerdeck/adapters";
import { Autotune } from "../src/autotune.js";
import { ProcessManager, roots, type ProcessOps, type ProcInfo } from "../src/process.js";
import { State } from "../src/state.js";
import { Watchdog } from "../src/watchdog.js";
import { PEARL_NET, TH, testConfig } from "./helpers.js";

const instant = async () => {};

/** Fake OS: processes exit on interrupt unless `stubborn`. */
function fakeOps(opts: { stubborn?: boolean } = {}) {
  let procs: ProcInfo[] = [];
  let nextPid = 100;
  const calls: string[] = [];
  const ops: ProcessOps = {
    async launch(spec) {
      calls.push(`launch ${spec.args.join(" ")}`);
      const pid = nextPid++;
      procs.push({ pid, ppid: 1, name: "krig-miner.exe" });
      return pid;
    },
    async list() {
      return procs;
    },
    async interrupt(pid) {
      calls.push(`interrupt ${pid}`);
      if (!opts.stubborn) procs = procs.filter((p) => p.pid !== pid);
      return true;
    },
    async forceKill(pid) {
      calls.push(`kill ${pid}`);
      procs = procs.filter((p) => p.pid !== pid);
    },
    async resetClocks() {
      calls.push("reset");
    },
  };
  return { ops, calls, seed: (p: ProcInfo[]) => (procs = p) };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("roots", () => {
  it("keeps only top-level processes (bzminer runs three under one name)", () => {
    const r = roots([
      { pid: 1, ppid: 50, name: "bzminer.exe" },
      { pid: 2, ppid: 1, name: "bzminer.exe" },
      { pid: 3, ppid: 2, name: "bzminer.exe" },
    ]);
    expect(r.map((p) => p.pid)).toEqual([1]);
  });
});

describe("ProcessManager", () => {
  it("stops gracefully, then starts the profile with the wallet and tuned clocks", async () => {
    const state = new State(testConfig());
    state.config.machine.profiles.tuned!.clocks = { coreLockMHz: 2692, coreOffsetMHz: 300 };
    const f = fakeOps();
    f.seed([{ pid: 7, ppid: 1, name: "krig-miner.exe" }]);
    const pm = new ProcessManager({ state, ops: f.ops, miners: { krig }, sleep: instant });
    await pm.start("tuned");
    expect(f.calls[0]).toBe("interrupt 7");
    expect(f.calls.some((c) => c.includes("reset"))).toBe(false); // clean stop → no reset
    expect(f.calls[1]).toContain("prl1EXAMPLEWALLETxxxxxxxxxxxx/rtx5070-krig");
    expect(f.calls[1]).toContain("--gpu-cclock 2692");
    expect(state.local.activeProfile).toBe("tuned");
  });

  it("force-kills and resets clocks when the miner ignores Ctrl+C", async () => {
    const state = new State(testConfig());
    const f = fakeOps({ stubborn: true });
    f.seed([{ pid: 7, ppid: 1, name: "krig-miner.exe" }]);
    const pm = new ProcessManager({
      state,
      ops: f.ops,
      miners: { krig },
      sleep: instant,
      stopTimeoutMs: 2000,
    });
    expect(await pm.stopAll()).toBe(true);
    expect(f.calls).toEqual(["interrupt 7", "kill 7", "reset"]);
  });

  it("runs control actions in the background, refuses while busy, and audits", async () => {
    const state = new State(testConfig());
    const audit = vi.fn();
    const pm = new ProcessManager({ state, ops: fakeOps().ops, miners: { krig }, sleep: instant, audit });
    expect(pm.control({ start: "tuned" }, "local")).toBe("working");
    expect(pm.control("stop", "local")).toMatch(/busy/);
    await settle();
    await settle();
    expect(state.busy).toBeNull();
    expect(audit).toHaveBeenCalledWith("local", "start", "tuned", "ok");
    expect(pm.control({ start: "nope" }, "local")).toMatch(/no profile/);
  });

  it("pauses the watchdog when the user presses Stop, clears activeProfile, and supports timed pause", async () => {
    const state = new State(testConfig());
    state.local.activeProfile = "tuned";
    const pm = new ProcessManager({ state, ops: fakeOps().ops, miners: { krig }, sleep: instant });
    pm.control("stop", "remote");
    expect(state.userStopped).toBe(true);
    await settle();
    await settle();
    expect(state.local.activeProfile).toBeNull();
    pm.control({ start: "tuned" }, "watchdog");
    expect(state.userStopped).toBe(true); // watchdog never un-pauses itself
    await settle();
    await settle();
    expect(pm.control({ pauseMinutes: 60 }, "local")).toBe("pausing for 60 min");
    expect(state.pausedUntil).not.toBeNull();
    expect(state.userStopped).toBe(false);
    await settle();
    await settle();
  });
});

describe("Watchdog", () => {
  function wd(opts: { tuning?: boolean } = {}) {
    const state = new State(testConfig());
    const restart = vi.fn();
    const notify = vi.fn();
    const w = new Watchdog({ state, restart, notify, tuning: () => !!opts.tuning, startedAt: 0 });
    return { state, restart, notify, w };
  }
  const T = 1_000_000; // well past the startup grace

  it("starts the autostart profile when no miner runs for a minute", () => {
    const { w, restart } = wd();
    w.tick(T);
    expect(restart).not.toHaveBeenCalled();
    w.tick(T + 61_000);
    expect(restart).toHaveBeenCalledWith("tuned", "no miner running", "watchdog");
  });

  it("restarts on zero hashrate and on missing shares", () => {
    const a = wd();
    a.state.local.miner = { miner: "krig", hashrate: 0, accepted: 5, rejected: 0, stale: 0 };
    a.w.tick(T);
    a.w.tick(T + 181_000);
    expect(a.restart).toHaveBeenCalledWith("tuned", "hashrate is zero", "watchdog");

    const b = wd();
    b.state.local.miner = { miner: "krig", hashrate: 121 * TH, accepted: 5, rejected: 0, stale: 0 };
    b.w.tick(T);
    b.w.tick(T + 21 * 60_000);
    expect(b.restart).toHaveBeenCalledWith("tuned", "no accepted share in 20 min", "watchdog");
  });

  it("leaves a healthy miner alone", () => {
    const { w, state, restart } = wd();
    state.local.miner = { miner: "krig", hashrate: 121 * TH, accepted: 5, rejected: 0, stale: 0 };
    w.tick(T);
    state.local.miner = { ...state.local.miner, accepted: 6 };
    w.tick(T + 15 * 60_000);
    expect(restart).not.toHaveBeenCalled();
  });

  it("stays out of it while the user pressed Stop, while busy, or while a tune runs", () => {
    for (const setup of [(s: State) => (s.userStopped = true), (s: State) => (s.busy = "switching")]) {
      const { w, state, restart } = wd();
      setup(state);
      w.tick(T);
      w.tick(T + 120_000);
      expect(restart).not.toHaveBeenCalled();
    }
    const t = wd({ tuning: true });
    t.w.tick(T);
    t.w.tick(T + 120_000);
    expect(t.restart).not.toHaveBeenCalled();
  });

  it("gives up after the hourly cap and only notifies once (no 2s alert spam)", () => {
    const { w, restart, notify } = wd();
    for (let i = 0; i < 6; i++) {
      w.tick(T + i * 120_000);
      w.tick(T + i * 120_000 + 61_000);
    }
    expect(restart).toHaveBeenCalledTimes(4);
    const giveUps = notify.mock.calls.filter((c) => c[0] === "Miner keeps failing");
    expect(giveUps).toHaveLength(1);
    expect(giveUps[0]![2]).toBe(5);
  });

  it("enforces mining schedules (pause and restore when window ends)", () => {
    const cfg = testConfig();
    cfg.machine.schedules = [{ name: "Peak pause", startHour: 16, endHour: 21, action: "pause" }];
    const state = new State(cfg);
    state.local.activeProfile = "tuned";
    const restart = vi.fn();
    const stop = vi.fn();
    const w = new Watchdog({ state, restart, stop, tuning: () => false, startedAt: 0 });
    const peak = new Date(2026, 5, 10, 17, 0, 0).getTime();
    w.tick(peak);
    expect(stop).toHaveBeenCalledWith("schedule: Peak pause", "schedule");
    expect(state.autoStopped).toBe(true);
    const after = new Date(2026, 5, 10, 21, 5, 0).getTime();
    w.tick(after);
    expect(restart).toHaveBeenCalledWith("tuned", 'schedule "Peak pause" ended', "schedule");
    expect(state.autoStopped).toBe(false);
  });

  it("auto-resumes after timed pause and stops on sustained critical GPU temperature", () => {
    const state = new State(testConfig());
    const restart = vi.fn();
    const stop = vi.fn();
    const notify = vi.fn();
    const w = new Watchdog({ state, restart, stop, notify, tuning: () => false, startedAt: 0 });
    state.pausedUntil = T + 60_000;
    state.resumeProfile = "tuned";
    w.tick(T);
    expect(restart).not.toHaveBeenCalled();
    w.tick(T + 61_000);
    expect(restart).toHaveBeenCalledWith("tuned", "pause ended", "watchdog");
    expect(state.pausedUntil).toBeNull();

    // Thermal protection
    state.local.miner = { miner: "krig", hashrate: 120 * TH, accepted: 5, rejected: 0, stale: 0 };
    state.local.gpus = [{ index: 0, name: "GPU", watts: 180, tempC: 88 }];
    w.tick(T + 100_000);
    expect(stop).not.toHaveBeenCalled();
    w.tick(T + 225_000);
    expect(stop).toHaveBeenCalledWith(expect.stringMatching(/thermal/), "thermal");
    expect(state.autoStopped).toBe(true);
    expect(notify).toHaveBeenCalledWith("Thermal shutdown", expect.any(String), 5);
    expect(notify.mock.calls.at(-1)![1]).toContain("88°C");
  });

  it("words thermal alerts in °F when the user picked Fahrenheit, but still compares in °C", () => {
    const cfg = testConfig();
    cfg.tempUnit = "F";
    const state = new State(cfg);
    const stop = vi.fn();
    const notify = vi.fn();
    const w = new Watchdog({ state, restart: vi.fn(), stop, notify, tuning: () => false, startedAt: 0 });
    state.local.miner = { miner: "krig", hashrate: 120 * TH, accepted: 5, rejected: 0, stale: 0 };
    state.local.gpus = [{ index: 0, name: "GPU", watts: 180, tempC: 88.4 }];
    const limitF = Math.round((cfg.machine.thermalProtection.criticalTempC * 9) / 5 + 32);
    w.tick(T);
    w.tick(T + 125_000);
    expect(stop).toHaveBeenCalled();
    const msg = notify.mock.calls.at(-1)![1] as string;
    expect(msg).toContain("191°F");
    expect(msg).toContain(`${limitF}°F`);
    expect(msg).not.toContain("°C");
  });

  it("in °F mode, a GPU below the °C limit is left alone (no °F-vs-°C mix-up)", () => {
    const cfg = testConfig();
    cfg.tempUnit = "F";
    const state = new State(cfg);
    const stop = vi.fn();
    const restart = vi.fn();
    const w = new Watchdog({ state, restart, stop, notify: vi.fn(), tuning: () => false, startedAt: 0 });
    state.local.miner = { miner: "krig", hashrate: 120 * TH, accepted: 5, rejected: 0, stale: 0 };
    // 84 °C is under the 85 °C limit, but 183 °F would be "over" it if units were mixed.
    state.local.gpus = [{ index: 0, name: "GPU", watts: 180, tempC: 84 }];
    for (let t = T; t <= T + 300_000; t += 2_000) {
      state.local.miner.accepted++;
      w.tick(t);
    }
    expect(stop).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/thermal/));
    expect(state.autoStopped).toBe(false);
  });

  it("auto-pauses below break-even and auto-resumes with hysteresis when price recovers", () => {
    const cfg = testConfig();
    cfg.machine.breakevenAutostop = {
      enabled: true,
      minutes: 60,
      resumeMarginPct: 5,
      resumeMinutes: 30,
      includeHeating: false,
    };
    const state = new State(cfg);
    state.pool.network = PEARL_NET;
    state.local.activeProfile = "tuned";
    state.local.miner = { miner: "krig", hashrate: 100 * TH, accepted: 5, rejected: 0, stale: 0 };
    state.local.gpus = [{ index: 0, name: "GPU", watts: 200, tempC: 60 }];
    const restart = vi.fn();
    const stop = vi.fn();
    const w = new Watchdog({ state, restart, stop, tuning: () => false, startedAt: 0 });

    // Price very low -> below break-even
    state.price.quote = { symbol: "PEARL-USD", price: 0.05, at: new Date(T), source: "test" };
    w.tick(T);
    w.tick(T + 61 * 60_000);
    expect(stop).toHaveBeenCalledWith("below break-even", "breakeven");
    expect(state.autoStopped).toBe(true);

    // Price recovers well above break-even -> resumes after 30 min
    state.local.miner = null;
    state.local.activeProfile = null;
    state.price.quote = { symbol: "PEARL-USD", price: 5.0, at: new Date(T + 70 * 60_000), source: "test" };
    w.tick(T + 70 * 60_000);
    expect(restart).not.toHaveBeenCalled();
    w.tick(T + 101 * 60_000);
    expect(restart).toHaveBeenCalledWith("tuned", "break-even recovered", "breakeven");
    expect(state.autoStopped).toBe(false);
  });
});

describe("Autotune", () => {
  it("measures each clock and keeps the most profitable one", async () => {
    const state = new State(
      testConfig({ autotune: { coreLockMHz: [0, 2400, 2100], warmupSec: 10, measureSec: 30 } }),
    );
    state.pool.network = PEARL_NET;
    state.price.quote = { symbol: "PEARL-USD", price: 1.7, at: new Date(), source: "test" };
    // Simulated card: lower clocks save lots of power for a little hashrate.
    const behaviour: Record<number, [number, number]> = {
      0: [129.3, 214],
      2400: [124, 160],
      2100: [110, 120],
    };
    let current = 0;
    const saved = vi.fn(async () => {});
    const at = new Autotune({
      state,
      sleep: instant,
      saveConfig: saved,
      startWithClocks: async (_k, clocks) => {
        current = clocks.coreLockMHz ?? 0;
        const [th, w] = behaviour[current] ?? [0, 0];
        state.local.miner = { miner: "krig", hashrate: th * TH, accepted: 1, rejected: 0, stale: 0 };
        state.local.gpus = [{ index: 0, name: "GPU", watts: w, tempC: 60 }];
      },
    });
    expect(at.start("tuned")).toMatch(/tuning 3 settings/);
    expect(at.start("tuned")).toBe("busy");
    while (at.running) await settle();
    expect(at.progress?.results.map((r) => r.coreLockMHz)).toEqual([0, 2400, 2100]);
    expect(at.progress?.best?.coreLockMHz).toBe(2400);
    expect(at.progress?.savedAs).toBe("tuned-tuned");
    expect(state.config.machine.profiles["tuned-tuned"]?.clocks?.coreLockMHz).toBe(2400);
    expect(saved).toHaveBeenCalledOnce();
    expect(current).toBe(2400); // switched to the winner
  });

  it("refuses to start without price data", () => {
    const state = new State(testConfig());
    const at = new Autotune({
      state,
      sleep: instant,
      saveConfig: async () => {},
      startWithClocks: async () => {},
    });
    expect(at.start("tuned")).toMatch(/price/);
  });

  it("supports mid-run cancellation and restores original clocks", async () => {
    const state = new State(
      testConfig({ autotune: { coreLockMHz: [0, 2400, 2100], warmupSec: 10, measureSec: 30 } }),
    );
    state.pool.network = PEARL_NET;
    state.price.quote = { symbol: "PEARL-USD", price: 1.7, at: new Date(), source: "test" };
    const started: Array<number | undefined> = [];
    const saved = vi.fn(async () => {});
    const at = new Autotune({
      state,
      saveConfig: saved,
      sleep: async () => {
        await settle();
      },
      startWithClocks: async (_k, clocks) => {
        started.push(clocks.coreLockMHz);
        if (started.length === 1) at.cancel();
      },
    });
    at.start("tuned");
    while (at.running) await settle();
    expect(at.progress?.cancelled).toBe(true);
    expect(saved).not.toHaveBeenCalled();
    expect(started.length).toBe(2); // step 1 + restore
  });
});
