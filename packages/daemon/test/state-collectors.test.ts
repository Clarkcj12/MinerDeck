import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir, platform } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MinerAdapter, PoolAdapter, PriceAdapter, Quote } from "@minerdeck/core";
import { Collectors, State, Store } from "../src/index.js";
import { PEARL_NET, TH, testConfig } from "./helpers.js";

function fakeMiner(hashrate: number | null): MinerAdapter {
  return {
    id: "krig",
    displayName: "KRig",
    processNames: ["krig-miner.exe"],
    capabilities: { coreLock: true, coreOffset: true, memLock: true, memOffset: true, powerLimit: true },
    stop: "ctrl-c",
    devFee: () => 0,
    launch: () => ({ exe: "", args: [], cwd: "" }),
    read: async () =>
      hashrate == null ? null : { miner: "krig", hashrate, accepted: 5, rejected: 0, stale: 0 },
  };
}

const fakePool: PoolAdapter = {
  id: "kryptex",
  displayName: "Kryptex",
  coins: ["pearl"],
  network: async () => PEARL_NET,
  account: async () => ({
    coin: "pearl",
    confirmed: 0.4,
    unconfirmed: 0.1,
    payoutThreshold: 1,
    maturationSec: 19_400,
  }),
  workers: async () => [
    {
      name: "rtx5070-krig",
      online: true,
      hashrate30m: 118 * TH,
      hashrate3h: 0,
      hashrate24h: 0,
      valid: 1,
      stale: 0,
      invalid: 0,
      lastShareAt: new Date(),
    },
    {
      name: "laptop",
      online: true,
      hashrate30m: 60 * TH,
      hashrate3h: 0,
      hashrate24h: 0,
      valid: 1,
      stale: 0,
      invalid: 0,
      lastShareAt: new Date(),
    },
  ],
  payouts: async () => [],
};

function fakePrice(spot = 1.7): PriceAdapter & { spotCalls: number } {
  const a = {
    id: "coinbase",
    displayName: "Coinbase",
    spotCalls: 0,
    symbol: () => "PEARL-USD",
    async spot(): Promise<Quote> {
      a.spotCalls++;
      return { symbol: "PEARL-USD", price: spot, change24h: 0, at: new Date(), source: "coinbase" };
    },
    closeAt: async () => spot,
  };
  return a;
}

function setup(minerHash: number | null = 121.6 * TH) {
  const state = new State(testConfig());
  const price = fakePrice();
  const c = new Collectors({
    state,
    http: async () => ({}),
    readTail: async () => null,
    miners: { krig: fakeMiner(minerHash) },
    pool: fakePool,
    price,
    sensors: [{ id: "fake", read: async () => [{ index: 0, name: "RTX 5070", watts: 139.4, tempC: 58 }] }],
  });
  return { state, c, price };
}

describe("collectors + snapshot", () => {
  it("attributes earnings per machine, never by splitting the account", async () => {
    const { state, c } = setup();
    await c.tickLocal();
    await c.tickPool();
    await c.tickPriceFallback();
    const s = state.snapshot(new Date(2026, 10, 30));
    // Local machine from its own miner; laptop from the pool's view (watts unknown).
    expect(s.machines.map((m) => [m.name, m.source])).toEqual([
      ["desktop", "local"],
      ["laptop", "pool"],
    ]);
    const desktop = s.machines[0]!;
    expect(desktop.coinsPerDay).toBeCloseTo(1.147, 2);
    expect(desktop.powerCostPerDay).toBeCloseTo(0.5888, 3);
    expect(desktop.breakEven).toBeCloseTo(0.513, 2);
    const laptop = s.machines[1]!;
    expect(laptop.powerCostPerDay).toBeNull(); // never guessed
    // November: 40% heat credit on known power cost only.
    expect(s.totals.heatCreditPerDay).toBeCloseTo(0.5888 * 0.4, 3);
    // 0.4 confirmed + 0.1 pending < 1 PRL: must mine 0.5 more, then wait 5.4 h for it to mature.
    expect(s.totals.payout.state).toBe("earning");
    expect(s.totals.payout.confirmedInHours).toBeGreaterThan(19_400 / 3600);
  });

  it("records which profile is running and keeps an hour of history", async () => {
    const { state, c } = setup();
    await c.tickLocal();
    expect(state.local.activeProfile).toBe("tuned");
    expect(state.history).toHaveLength(1);
    expect(state.history[0]!.watts).toBe(139.4);
  });

  it("shows no local machine when no miner answers", async () => {
    const { state, c } = setup(null);
    await c.tickLocal();
    expect(state.snapshot().machines.filter((m) => m.source === "local")).toHaveLength(0);
  });

  it("falls back to REST prices when there is no live stream", async () => {
    const { state, c, price } = setup();
    await c.tickPriceFallback();
    expect(price.spotCalls).toBe(1);
    expect(state.price.quote?.price).toBe(1.7);
    expect(state.price.live).toBe(false);
  });

  it("never runs two local reads at once, so a slow old read can't overwrite a newer one", async () => {
    const state = new State(testConfig());
    let calls = 0;
    let release!: () => void;
    const slow: MinerAdapter = {
      ...fakeMiner(100 * TH),
      read: async () => {
        calls++;
        await new Promise<void>((r) => (release = r));
        return { miner: "krig", hashrate: 100 * TH, accepted: 1, rejected: 0, stale: 0 };
      },
    };
    const c = new Collectors({
      state,
      http: async () => ({}),
      readTail: async () => null,
      miners: { krig: slow },
      pool: fakePool,
      price: fakePrice(),
      sensors: [],
    });
    const first = c.tickLocal();
    const second = c.tickLocal(); // the 2 s timer fires while the first read is still running
    expect(second).toBe(first);
    await vi.waitFor(() => expect(calls).toBe(1));
    release();
    await first;
    expect(calls).toBe(1);
    const third = c.tickLocal(); // once done, the next tick reads again
    await vi.waitFor(() => expect(calls).toBe(2));
    release();
    await third;
  });

  it("keeps the last pool data and reports the error when the pool is down", async () => {
    const { state, c } = setup();
    await c.tickPool();
    const failing = { ...fakePool, network: vi.fn(async () => Promise.reject(new Error("503"))) };
    // swap pool by constructing a second collector over the same state
    const c2 = new Collectors({
      state,
      http: async () => ({}),
      readTail: async () => null,
      miners: {},
      pool: failing,
      price: fakePrice(),
      sensors: [],
    });
    await c2.tickPool();
    expect(state.pool.error).toMatch(/503/);
    expect(state.pool.network).toEqual(PEARL_NET);
  });
});

describe("Store", () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("round-trips config and returns null before first run", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "minerdeck-"));
    const store = new Store(dir);
    expect(await store.loadConfig()).toBeNull();
    await store.saveConfig(testConfig());
    expect((await store.loadConfig())?.machine.name).toBe("desktop");
  });

  it("refuses to save an invalid config", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "minerdeck-"));
    const store = new Store(dir);
    await expect(store.saveConfig({ ...testConfig(), coin: "" })).rejects.toThrow();
  });

  it("writes secrets separately (owner-only on POSIX)", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "minerdeck-"));
    const store = new Store(dir);
    await store.updateSecrets((s) => (s.values = { ntfyTopic: "minerdeck-abcdefghijklmnop" }));
    expect(JSON.parse(await readFile(store.secretsPath, "utf8")).values.ntfyTopic).toMatch(/^minerdeck-/);
    if (platform() !== "win32") expect((await stat(store.secretsPath)).mode & 0o777).toBe(0o600);
  });
});
