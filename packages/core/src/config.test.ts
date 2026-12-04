import { describe, expect, it } from "vitest";
import { ConfigError, configJsonSchema, parseConfig } from "./config.js";

const minimal = {
  version: 1,
  coin: "pearl",
  wallet: "prl1exampleexampleexample",
  pool: { adapter: "kryptex" },
  electricity: { pricePerKwh: 0.176 },
  machine: {
    name: "desktop",
    autostartProfile: "tuned",
    profiles: {
      tuned: {
        name: "KRig tuned",
        miner: "krig",
        exePath: "C:\\Mining\\krig-miner.exe",
        pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
        worker: "rtx5070-krig",
        clocks: { coreLockMHz: 2692, coreOffsetMHz: 300, memLockMHz: 405 },
      },
    },
  },
};

describe("parseConfig", () => {
  it("accepts a minimal config and fills safe defaults", () => {
    const c = parseConfig(minimal);
    expect(c.server.port).toBe(8420);
    expect(c.server.remoteAccess.enabled).toBe(false); // remote access is opt-in
    expect(c.machine.watchdog.enabled).toBe(true);
    expect(c.machine.profiles.tuned?.apiPort).toBe(12000);
    expect(c.machine.profiles.tuned?.extraArgs).toEqual([]);
    expect(c.price.adapter).toBe("coinbase");
    expect(c.tempUnit).toBe("C");
  });

  it("accepts °C or °F as the temperature display unit, nothing else", () => {
    expect(parseConfig({ ...minimal, tempUnit: "F" }).tempUnit).toBe("F");
    expect(() => parseConfig({ ...minimal, tempUnit: "K" })).toThrow();
  });

  it("rejects unknown keys (typos shouldn't be silently ignored)", () => {
    expect(() => parseConfig({ ...minimal, electricty: {} })).toThrow(ConfigError);
  });

  it("reports a missing autostart profile with its path", () => {
    try {
      parseConfig({ ...minimal, machine: { ...minimal.machine, autostartProfile: "nope" } });
      expect.unreachable();
    } catch (e) {
      expect((e as ConfigError).issues.join()).toMatch(/machine\.autostartProfile: no profile named "nope"/);
    }
  });

  it("rejects worker names that could break miner command lines", () => {
    const bad = structuredClone(minimal);
    bad.machine.profiles.tuned.worker = "rig 1; rm -rf /";
    expect(() => parseConfig(bad)).toThrow(/worker/);
  });

  it("emits a JSON Schema for editors", () => {
    const s = configJsonSchema() as { type?: string; properties?: Record<string, unknown> };
    expect(s.type).toBe("object");
    expect(s.properties).toHaveProperty("electricity");
  });
});
