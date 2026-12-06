import { describe, expect, it, vi } from "vitest";
import { createSmartPlug, krig } from "@minerdeck/adapters";
import { hardwareRoi } from "@minerdeck/core";
import { AgentPoller, AgentServer } from "../src/agent.js";
import { AlertEvaluator } from "../src/alerts.js";
import { Collectors } from "../src/collectors.js";
import { Ledger } from "../src/ledger.js";
import { ProcessManager, type ProcessOps } from "../src/process.js";
import { DashboardServer } from "../src/server.js";
import { AGENT_PROTOCOL_VERSION, DAEMON_VERSION, State } from "../src/state.js";
import { generateSelfSignedCert } from "../src/tls.js";
import { PEARL_NET, TH, testConfig } from "./helpers.js";

const noopOps: ProcessOps = {
  launch: async () => 123,
  list: async () => [],
  interrupt: async () => true,
  forceKill: async () => {},
  resetClocks: async () => {},
};

describe("Hardware ROI", () => {
  it("tracks recovered cost, percentage, and estimated payback days", () => {
    const r = hardwareRoi({ cost: 600, realizedNet: 150, dailyProfit: 3 });
    expect(r).toEqual({
      cost: 600,
      recovered: 150,
      remaining: 450,
      pctRecovered: 25,
      paybackDays: 150,
    });
    expect(hardwareRoi({ cost: 600, realizedNet: 700, dailyProfit: 2 })?.paybackDays).toBe(0);
    expect(hardwareRoi({ cost: 600, realizedNet: 100, dailyProfit: -0.5 })?.paybackDays).toBeNull();
  });
});

describe("Smart-plug wall power & power-cycle", () => {
  it("uses smart-plug wall power over GPU board power in snapshot and supports power-cycle", async () => {
    const cfg = testConfig();
    cfg.machine.powerMeter = {
      type: "shelly-gen2",
      url: "http://192.168.1.99",
      channel: 0,
      allowPowerCycle: true,
    };
    const state = new State(cfg);
    state.pool.network = PEARL_NET;
    state.price.quote = { symbol: "PEARL-USD", price: 1.7, at: new Date(), source: "test" };

    const plug = createSmartPlug(cfg.machine.powerMeter);
    const collectors = new Collectors({
      state,
      http: async (url) => {
        if (url.includes("Switch.GetStatus")) return { apower: 175.5 };
        return {
          miner_version: "1.8.2",
          devices: [
            {
              index: 0,
              algorithms: [
                { name: "pearl", hashrate: 120 * TH, shares: { accepted: 10, rejected: 0, stale: 0 } },
              ],
            },
          ],
        };
      },
      readTail: async () => null,
      miners: { krig },
      pool: {
        id: "mock",
        displayName: "Mock",
        coins: ["pearl"],
        network: async () => PEARL_NET,
        account: async () => ({ coin: "pearl", confirmed: 0, unconfirmed: 0, payoutThreshold: 1 }),
        workers: async () => [],
        payouts: async () => [],
      },
      price: {
        id: "mock",
        displayName: "Mock",
        symbol: () => "PEARL-USD",
        spot: async () => ({ symbol: "PEARL-USD", price: 1.7, at: new Date(), source: "mock" }),
        closeAt: async () => 1.7,
      },
      sensors: [{ id: "gpu", read: async () => [{ index: 0, name: "RTX 5070", watts: 140, tempC: 58 }] }],
      powerMeter: plug,
    });

    await collectors.tickLocal();
    const snap = state.snapshot();
    expect(snap.local.powerSource).toBe("wall");
    expect(snap.local.wallWatts).toBe(175.5);
    expect(snap.machines[0]?.watts).toBe(175.5);
    expect(snap.machines[0]?.gpuWatts).toBe(140);
    expect(snap.machines[0]?.powerSource).toBe("wall");
  });
});

describe("Extended hardware alerts (VRAM, fan, rejected shares, efficiency)", () => {
  it("fires alerts for hot VRAM, stalled fan, high rejected share rate, and H/W degradation", () => {
    const cfg = testConfig();
    cfg.alerts = {
      maxTempC: 85,
      maxMemTempC: 95,
      minFanPct: 20,
      maxRejectedPct: 5,
      efficiencyDropPct: 15,
      hashrateDropPct: 50,
      workerOfflineMinutes: 15,
      priceMovePct: 50,
    };
    const state = new State(cfg);
    const notify = vi.fn();
    const ev = new AlertEvaluator({ state, notify, cooldownMs: 60_000 });
    const t0 = 1_700_000_000_000;

    state.local.miner = { miner: "krig", hashrate: 100 * TH, accepted: 20, rejected: 5, stale: 0 };
    state.local.gpus = [{ index: 0, name: "GPU0", watts: 100, tempC: 68, memTempC: 98, fanPct: 5 }];
    const a1 = ev.tick(t0);
    expect(a1.some((s) => s.includes("VRAM 98°C"))).toBe(true);
    expect(a1.some((s) => s.includes("fan 5%"))).toBe(true);
    expect(a1.some((s) => s.includes("rejected shares 20.0%"))).toBe(true);

    // Double wattage at same hashrate -> 50% efficiency (H/W) drop sustained >= 60s
    state.local.gpus = [{ index: 0, name: "GPU0", watts: 200, tempC: 68, memTempC: 80, fanPct: 60 }];
    ev.tick(t0 + 10_000);
    const a2 = ev.tick(t0 + 75_000);
    expect(a2.some((s) => s.includes("efficiency (H/W) degraded 50%"))).toBe(true);
  });
});

describe("Versioned Agent Protocol, Health Diagnostics & Group Fleet Control", () => {
  it("exposes protocolVersion, version, uptimeSec, pollLatencyMs, and group-scoped fleet control", async () => {
    const cert = generateSelfSignedCert("garage-rig");
    const agentState = new State(testConfig());
    agentState.config.machine.name = "garage-rig";
    const agentPm = new ProcessManager({
      state: agentState,
      ops: noopOps,
      miners: { krig },
      sleep: async () => {},
    });
    const agentServer = new AgentServer({
      state: agentState,
      cert,
      agentKey: "agent-secret-key-123456",
      processManager: agentPm,
    });
    const agentPort = await agentServer.listen(0, "127.0.0.1");

    const dashCfg = testConfig();
    dashCfg.machine.group = "office";
    dashCfg.machine.hardwareCost = 700;
    dashCfg.agents = [
      {
        name: "garage-rig",
        url: `https://127.0.0.1:${agentPort}`,
        group: "garage",
        hardwareCost: 300,
        certFingerprint: cert.fingerprint256,
      },
    ];
    const dashState = new State(dashCfg);
    const ledger = new Ledger(":memory:");
    const dashPm = new ProcessManager({
      state: dashState,
      ops: noopOps,
      miners: { krig },
      sleep: async () => {},
    });
    const poller = new AgentPoller({
      state: dashState,
      getSecrets: () => ({ agents: { "garage-rig": "agent-secret-key-123456" } }),
    });
    const server = new DashboardServer({
      state: dashState,
      ledger,
      processManager: dashPm,
      agents: poller,
      getSecrets: () => ({}),
    });
    const dashPort = await server.listen(0, "127.0.0.1");
    try {
      await poller.pollAll();
      const base = `http://127.0.0.1:${dashPort}`;
      const stRes = await fetch(`${base}/api/auth/status`);
      const { csrfToken } = (await stRes.json()) as { csrfToken: string };

      const stateRes = await fetch(`${base}/api/state`);
      const payload = (await stateRes.json()) as {
        version: string;
        protocolVersion: number;
        groups: string[];
        hardwareRoi: { cost: number } | null;
        agents: Array<{ name: string; protocolVersion: number; version: string; pollLatencyMs: number }>;
      };
      expect(payload.version).toBe(DAEMON_VERSION);
      expect(payload.protocolVersion).toBe(AGENT_PROTOCOL_VERSION);
      expect(payload.groups).toEqual(["office", "garage"]);
      expect(payload.hardwareRoi?.cost).toBe(1000);
      expect(payload.agents[0]).toMatchObject({
        name: "garage-rig",
        protocolVersion: AGENT_PROTOCOL_VERSION,
        version: DAEMON_VERSION,
      });
      expect(payload.agents[0]!.pollLatencyMs).toBeGreaterThanOrEqual(0);

      // Pause ONLY group "garage" -> local ("office") is skipped, garage-rig is paused!
      const fleetRes = await fetch(`${base}/api/fleet/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ action: "pause", minutes: 60, group: "garage" }),
      });
      const fleetJson = (await fleetRes.json()) as { local: string; agents: Record<string, string> };
      expect(fleetJson.local).toContain("group mismatch");
      expect(fleetJson.agents["garage-rig"]).toContain("pausing for 60 min");
    } finally {
      poller.stop();
      await server.close();
      await agentServer.close();
      ledger.close();
    }
  });
});
