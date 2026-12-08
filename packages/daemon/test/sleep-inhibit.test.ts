import { describe, expect, it, vi } from "vitest";
import { SleepInhibitor, type SleepLock } from "../src/sleep-inhibit.js";
import { State } from "../src/state.js";
import { TH, testConfig } from "./helpers.js";

function makeHarness(opts: { preventSleep?: "mining" | "always" | "off"; releaseGraceMs?: number } = {}) {
  const cfg = testConfig();
  if (opts.preventSleep) cfg.machine.preventSleep = opts.preventSleep;
  const state = new State(cfg);
  let now = 1_800_000_000_000;
  let tuning = false;
  const locks: Array<{ released: boolean; triggerExit: () => void }> = [];
  const acquire = vi.fn((onUnexpectedExit: () => void): SleepLock => {
    const rec = { released: false, triggerExit: onUnexpectedExit };
    locks.push(rec);
    return {
      release() {
        rec.released = true;
      },
    };
  });
  const inh = new SleepInhibitor({
    state,
    tuning: () => tuning,
    acquire,
    releaseGraceMs: opts.releaseGraceMs ?? 30_000,
    now: () => now,
  });
  return {
    state,
    inh,
    acquire,
    locks,
    setNow: (t: number) => {
      now = t;
    },
    advance: (ms: number) => {
      now += ms;
    },
    setTuning: (v: boolean) => {
      tuning = v;
    },
  };
}

describe("SleepInhibitor", () => {
  it("acquires while mining, survives brief miner-read blips, and releases after grace", () => {
    const h = makeHarness();
    h.inh.tick();
    expect(h.inh.active).toBe(false);
    expect(h.acquire).toHaveBeenCalledTimes(0);

    h.state.local.miner = { miner: "krig", hashrate: 100 * TH, accepted: 1, rejected: 0, stale: 0 };
    h.inh.tick();
    expect(h.inh.active).toBe(true);
    expect(h.acquire).toHaveBeenCalledTimes(1);

    // Brief blip (10s < 30s grace): lock stays held
    h.state.local.miner = null;
    h.inh.tick();
    h.advance(10_000);
    h.inh.tick();
    expect(h.inh.active).toBe(true);
    expect(h.locks[0]!.released).toBe(false);

    // Miner returns before grace expires: stays on same lock
    h.state.local.miner = { miner: "krig", hashrate: 100 * TH, accepted: 2, rejected: 0, stale: 0 };
    h.advance(5_000);
    h.inh.tick();
    expect(h.acquire).toHaveBeenCalledTimes(1);

    // Miner goes away for >= 30s: releases cleanly
    h.state.local.miner = null;
    h.advance(2_000);
    h.inh.tick();
    h.advance(30_000);
    h.inh.tick();
    expect(h.inh.active).toBe(false);
    expect(h.locks[0]!.released).toBe(true);
  });

  it("releases immediately when the user stops or pauses mining, or switches mode to off", () => {
    const h = makeHarness();
    h.state.local.miner = { miner: "krig", hashrate: 100 * TH, accepted: 1, rejected: 0, stale: 0 };
    h.inh.tick();
    expect(h.inh.active).toBe(true);

    // User stops mining -> immediate release without waiting 30s
    h.state.local.miner = null;
    h.state.userStopped = true;
    h.inh.tick();
    expect(h.inh.active).toBe(false);
    expect(h.locks[0]!.released).toBe(true);

    // Always mode acquires even while stopped, and off releases immediately
    h.state.config = { ...h.state.config, machine: { ...h.state.config.machine, preventSleep: "always" } };
    h.inh.tick();
    expect(h.inh.active).toBe(true);
    h.state.config = { ...h.state.config, machine: { ...h.state.config.machine, preventSleep: "off" } };
    h.inh.tick();
    expect(h.inh.active).toBe(false);
  });

  it("holds lock while autotuning and backs off before retrying after an unexpected child exit", () => {
    const h = makeHarness();
    h.setTuning(true);
    h.inh.tick();
    expect(h.inh.active).toBe(true);
    expect(h.acquire).toHaveBeenCalledTimes(1);

    // Simulate helper crash -> drops active, waits 5s backoff before re-acquiring
    h.locks[0]!.triggerExit();
    expect(h.inh.active).toBe(false);
    h.advance(2_000);
    h.inh.tick();
    expect(h.acquire).toHaveBeenCalledTimes(1);
    h.advance(3_500);
    h.inh.tick();
    expect(h.acquire).toHaveBeenCalledTimes(2);
    expect(h.inh.active).toBe(true);

    h.inh.stop();
    expect(h.inh.active).toBe(false);
    expect(h.locks[1]!.released).toBe(true);
  });
});
