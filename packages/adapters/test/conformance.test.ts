/**
 * Adapter Conformance Test Kit:
 * Shared contract suite that every built-in (and community-contributed) MinerAdapter,
 * PoolAdapter, PriceAdapter, PowerMeterAdapter, and GpuSensor must pass.
 */
import { describe, expect, it } from "vitest";
import type { HttpGet } from "@minerdeck/core";
import {
  createAmdSmi,
  createNvidiaSmi,
  createPriceAdapter,
  createSmartPlug,
  miners,
  pools,
} from "../src/index.js";

const failingHttp: HttpGet = async () => {
  throw new Error("ECONNREFUSED");
};

const COIN_FOR_MINER: Record<string, string> = {
  krig: "pearl",
  bzminer: "pearl",
  lolminer: "ethereum-classic",
  rigel: "ravencoin",
};

describe("MinerAdapter conformance", () => {
  for (const adapter of Object.values(miners)) {
    describe(adapter.id, () => {
      it("exposes valid metadata, process names, and bounded dev fee", () => {
        expect(adapter.id).toMatch(/^[a-z0-9-]+$/);
        expect(adapter.displayName.length).toBeGreaterThan(0);
        expect(adapter.processNames.length).toBeGreaterThan(0);
        const fee = adapter.devFee({ adapter: "other", url: "stratum+tcp://example:1234" });
        expect(fee).toBeGreaterThanOrEqual(0);
        expect(fee).toBeLessThan(0.2);
      });

      it("builds a shell-free argv LaunchSpec for a supported coin", () => {
        const coin = COIN_FOR_MINER[adapter.id] ?? "pearl";
        const spec = adapter.launch({
          exePath: "/opt/miners/miner",
          pool: { adapter: "kryptex", url: "stratum+ssl://pool.example:8048" },
          wallet: "WALLET_ADDRESS_12345678",
          worker: "rig-1",
          coin,
          apiPort: 12000,
          clocks: { coreLockMHz: 1800, powerLimitW: 150 },
          extraArgs: ["--custom-flag"],
        });
        expect(spec.exe).toBe("/opt/miners/miner");
        expect(Array.isArray(spec.args)).toBe(true);
        expect(spec.args).toContain("--custom-flag");
        expect(spec.cwd.length).toBeGreaterThan(0);
      });

      it("returns null gracefully when unreachable", async () => {
        const stats = await adapter.read({
          http: failingHttp,
          apiPort: 12000,
          logPath: "/nonexistent.log",
          readTail: async () => null,
        });
        expect(stats).toBeNull();
      });
    });
  }
});

describe("PoolAdapter conformance", () => {
  for (const pool of Object.values(pools)) {
    describe(pool.id, () => {
      it("declares supported coins and rejects unknown coins cleanly", async () => {
        expect(pool.id).toMatch(/^[a-z0-9-]+$/);
        expect(pool.coins.length).toBeGreaterThan(0);
        await expect(pool.network("definitely-not-a-coin", failingHttp)).rejects.toThrow();
      });
    });
  }
});

describe("PriceAdapter conformance", () => {
  for (const id of ["coinbase", "coingecko"]) {
    describe(id, () => {
      it("maps known coins explicitly and returns null for unmapped coins", () => {
        const adapter = createPriceAdapter(id);
        expect(adapter.id).toBe(id);
        expect(adapter.symbol("bitcoin", "USD")).toBeTruthy();
        expect(adapter.symbol("unlisted-unknown-coin", "USD")).toBeNull();
      });
    });
  }
});

describe("PowerMeterAdapter (smart plugs) conformance", () => {
  const samples = [
    {
      type: "shelly-gen1" as const,
      payload: { meters: [{ power: 168.4, total: 60000 }] },
      expectedWatts: 168.4,
    },
    {
      type: "shelly-gen2" as const,
      payload: { apower: 172.1, aenergy: { total: 1250 } },
      expectedWatts: 172.1,
    },
    {
      type: "tasmota" as const,
      payload: { StatusSNS: { ENERGY: { Power: 185, Total: 4.2 } } },
      expectedWatts: 185,
    },
  ];

  for (const s of samples) {
    describe(s.type, () => {
      it("reads wall power, degrades to null on outage, and gates powerCycle behind allowPowerCycle", async () => {
        const plug = createSmartPlug({ type: s.type, url: "http://192.168.1.50", allowPowerCycle: false });
        const reading = await plug.read(async () => s.payload);
        expect(reading?.watts).toBeCloseTo(s.expectedWatts);
        expect(reading?.source).toBe("wall");
        expect(await plug.read(failingHttp)).toBeNull();
        await expect(plug.powerCycle!(async () => ({}))).rejects.toThrow(/disabled/);

        const enabled = createSmartPlug({ type: s.type, url: "http://192.168.1.50", allowPowerCycle: true });
        const called: string[] = [];
        await enabled.powerCycle!(async (url) => {
          called.push(url);
          return {};
        });
        expect(called).toHaveLength(1);
      });
    });
  }
});

describe("GpuSensor conformance", () => {
  it("returns empty array cleanly when tools are unavailable", async () => {
    const err = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const execFail = async () => {
      throw err;
    };
    expect(await createNvidiaSmi(execFail).read()).toEqual([]);
    const amd = createAmdSmi(execFail);
    expect(await amd.read()).toEqual([]);
    // Second call uses cached unavailability without throwing
    expect(await amd.read()).toEqual([]);
  });
});
