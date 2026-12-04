import { X509Certificate } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { krig } from "@minerdeck/adapters";
import { AgentPoller, AgentServer } from "../src/agent.js";
import {
  RateLimiter,
  hashPassword,
  hostAllowed,
  ipInCidrs,
  isLoopbackIp,
  normalizeIp,
  parseHostHeader,
  verifyPassword,
} from "../src/auth.js";
import { ProcessManager, type ProcessOps, type ProcInfo } from "../src/process.js";
import { State } from "../src/state.js";
import { generateSelfSignedCert, loadOrCreateAgentCert, pinnedHttpsJson } from "../src/tls.js";
import { testConfig } from "./helpers.js";

describe("auth & network guards", () => {
  it("parses Host headers with and without ports, including IPv6", () => {
    expect(parseHostHeader("127.0.0.1:8420")).toEqual({ name: "127.0.0.1", port: "8420" });
    expect(parseHostHeader("LocalHost")).toEqual({ name: "localhost", port: null });
    expect(parseHostHeader("[::1]:8420")).toEqual({ name: "::1", port: "8420" });
    expect(parseHostHeader("[::1]")).toEqual({ name: "::1", port: null });
    expect(parseHostHeader("::1")).toEqual({ name: "::1", port: null });
    expect(parseHostHeader("")).toEqual({ name: "", port: null });
    expect(parseHostHeader(undefined)).toEqual({ name: "", port: null });
  });

  it("hashes and verifies scrypt passwords", async () => {
    await expect(hashPassword("short")).rejects.toThrow(/8 characters/);
    const h = await hashPassword("correct-horse-battery");
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(await verifyPassword("correct-horse-battery", h)).toBe(true);
    expect(await verifyPassword("wrong-password", h)).toBe(false);
    expect(await verifyPassword("x", "bogus")).toBe(false);
  });

  it("matches IPv4, IPv6, and IPv4-mapped IPv6 CIDRs", () => {
    expect(normalizeIp("::ffff:100.80.1.5")).toBe("100.80.1.5");
    expect(isLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackIp("::1")).toBe(true);
    expect(isLoopbackIp("100.80.1.5")).toBe(false);
    const ts = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];
    expect(ipInCidrs("100.127.255.1", ts)).toBe(true);
    expect(ipInCidrs("::ffff:100.64.0.1", ts)).toBe(true);
    expect(ipInCidrs("fd7a:115c:a1e0::42", ts)).toBe(true);
    expect(ipInCidrs("8.8.8.8", ts)).toBe(false);
    expect(ipInCidrs("2001:db8::1", ts)).toBe(false);
  });

  it("blocks DNS rebinding via hostAllowed", () => {
    const ts = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];
    expect(hostAllowed("127.0.0.1:8420", "local", 8420, ts)).toBe(true);
    expect(hostAllowed("[::1]:8420", "local", 8420, ts)).toBe(true);
    expect(hostAllowed("evil.com:8420", "local", 8420, ts)).toBe(false);
    expect(hostAllowed("100.80.1.2:8420", "remote", 8420, ts)).toBe(true);
    expect(hostAllowed("[fd7a:115c:a1e0::1]:8420", "remote", 8420, ts)).toBe(true);
    expect(hostAllowed("rig.tail123.ts.net:8420", "remote", 8420, ts)).toBe(true);
    expect(hostAllowed("evil.com:8420", "remote", 8420, ts)).toBe(false);
  });

  it("rate limits repeated login attempts", () => {
    const rl = new RateLimiter(3, 60_000);
    expect(rl.allow("100.64.0.1", 1000)).toBe(true);
    expect(rl.allow("100.64.0.1", 2000)).toBe(true);
    expect(rl.allow("100.64.0.1", 3000)).toBe(true);
    expect(rl.allow("100.64.0.1", 4000)).toBe(false);
    expect(rl.allow("100.64.0.1", 65_000)).toBe(true);
  });
});

describe("pure-Node TLS & HTTPS AgentServer", () => {
  it("generates a valid X.509 cert and persists it in dataDir", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minerdeck-tls-"));
    try {
      const c1 = await loadOrCreateAgentCert(dir, "laptop");
      expect(c1.fingerprint256).toMatch(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/);
      const x = new X509Certificate(c1.certPem);
      expect(x.subject).toContain("CN=laptop");
      const c2 = await loadOrCreateAgentCert(dir, "laptop");
      expect(c2.fingerprint256).toBe(c1.fingerprint256);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("polls and controls a remote agent over fingerprint-pinned HTTPS, rejecting mismatches", async () => {
    const cert = generateSelfSignedCert("laptop-test");
    const wrongCert = generateSelfSignedCert("attacker");
    const agentState = new State(testConfig());
    agentState.config.machine.name = "laptop";
    agentState.local.miner = { miner: "krig", hashrate: 60e12, accepted: 12, rejected: 0, stale: 0 };
    agentState.local.gpus = [{ index: 0, name: "RTX 4060 Laptop", watts: 85, tempC: 66 }];
    agentState.local.activeProfile = "tuned";

    let procs: ProcInfo[] = [{ pid: 55, ppid: 1, name: "krig-miner.exe" }];
    const ops: ProcessOps = {
      async launch() {
        procs = [{ pid: 56, ppid: 1, name: "krig-miner.exe" }];
        return 56;
      },
      async list() {
        return procs;
      },
      async interrupt() {
        procs = [];
        return true;
      },
      async forceKill() {
        procs = [];
      },
      async resetClocks() {},
    };
    const pm = new ProcessManager({ state: agentState, ops, miners: { krig }, sleep: async () => {} });
    const srv = new AgentServer({
      state: agentState,
      cert,
      agentKey: "secret-agent-key",
      processManager: pm,
    });
    const port = await srv.listen(0, "127.0.0.1");

    try {
      // Mismatched fingerprint is rejected before HTTP request succeeds
      await expect(
        pinnedHttpsJson(`https://127.0.0.1:${port}/agent`, {
          headers: { "X-Agent-Key": "secret-agent-key" },
          certFingerprint: wrongCert.fingerprint256,
        }),
      ).rejects.toThrow(/fingerprint mismatch/);

      // Wrong agent key returns HTTP 403
      await expect(
        pinnedHttpsJson(`https://127.0.0.1:${port}/agent`, {
          headers: { "X-Agent-Key": "wrong-key" },
          certFingerprint: cert.fingerprint256,
        }),
      ).rejects.toThrow(/403/);

      // Poller & remote control with pinned fingerprint succeeds
      const dashCfg = testConfig();
      dashCfg.agents = [
        { name: "laptop", url: `https://127.0.0.1:${port}`, certFingerprint: cert.fingerprint256 },
      ];
      const dashState = new State(dashCfg);
      const poller = new AgentPoller({
        state: dashState,
        getSecrets: () => ({ agents: { laptop: "secret-agent-key" } }),
      });

      // A manual poll (e.g. after pairing) during a scheduled one shares it instead of racing it.
      const pollOne = vi.spyOn(poller as unknown as { pollOne: () => Promise<void> }, "pollOne");
      await Promise.all([poller.pollAll(), poller.pollAll()]);
      expect(pollOne).toHaveBeenCalledTimes(1);
      // After pairing or a settings change, the poll waits for the running one, then polls again.
      let running = 0;
      let overlapped = false;
      pollOne.mockImplementation(async () => {
        if (running++) overlapped = true;
        await new Promise((r) => setTimeout(r, 20));
        running--;
      });
      pollOne.mockClear();
      await Promise.all([poller.pollAll(), poller.pollAll({ fresh: true }), poller.pollAll()]);
      expect(pollOne).toHaveBeenCalledTimes(2);
      expect(overlapped).toBe(false);
      pollOne.mockRestore();
      const rep = dashState.agents.get("laptop");
      expect(rep?.miner?.hashrate).toBe(60e12);
      expect(rep?.activeProfile).toBe("tuned");

      const res = await poller.control("laptop", { action: "pause", minutes: 60 });
      expect(res).toBe("pausing for 60 min");
      expect(agentState.pausedUntil).not.toBeNull();
    } finally {
      await srv.close();
    }
  });
});
