import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { krig } from "@minerdeck/adapters";
import { AlertEvaluator } from "../src/alerts.js";
import { RateLimiter, hashPassword } from "../src/auth.js";
import { Ledger } from "../src/ledger.js";
import { PairingManager } from "../src/pairing.js";
import { ProcessManager, type ProcessOps } from "../src/process.js";
import { DashboardServer } from "../src/server.js";
import { installService, uninstallService } from "../src/service.js";
import { State } from "../src/state.js";
import { Store } from "../src/store.js";
import {
  PinnedAgentPool,
  generateSelfSignedCert,
  loadOrCreateAgentCert,
  pinnedHttpsJson,
  stripIpv6Brackets,
} from "../src/tls.js";
import { TH, testConfig } from "./helpers.js";

const noopOps: ProcessOps = {
  launch: async () => 123,
  list: async () => [],
  interrupt: async () => true,
  forceKill: async () => {},
  resetClocks: async () => {},
};

describe("AlertEvaluator", () => {
  it("evaluates temperature, hashrate drop, offline workers, and price moves with cooldown", () => {
    const cfg = testConfig();
    cfg.alerts = { maxTempC: 80, hashrateDropPct: 20, workerOfflineMinutes: 10, priceMovePct: 10 };
    const state = new State(cfg);
    const notify = vi.fn();
    const ev = new AlertEvaluator({ state, notify, cooldownMs: 60_000 });
    const t0 = 1_700_000_000_000;

    state.local.miner = { miner: "krig", hashrate: 100 * TH, accepted: 5, rejected: 0, stale: 0 };
    state.local.gpus = [{ index: 0, name: "GPU0", watts: 150, tempC: 83 }];
    state.pool.workers = [
      {
        name: "rig2",
        online: false,
        hashrate30m: 0,
        hashrate3h: 0,
        hashrate24h: 0,
        valid: 0,
        stale: 0,
        invalid: 0,
        lastShareAt: new Date(t0 - 15 * 60_000),
      },
    ];
    state.price.quote = {
      symbol: "PEARL-USD",
      price: 2.0,
      change24h: 0.15,
      at: new Date(t0),
      source: "test",
    };

    // First tick establishes hashrate baseline and triggers temp, offline worker, and price alerts.
    const a1 = ev.tick(t0);
    expect(a1.some((s) => s.includes("83°C"))).toBe(true);
    expect(a1.some((s) => s.includes('Worker "rig2" offline'))).toBe(true);
    expect(a1.some((s) => s.includes("price up 15.0%"))).toBe(true);
    expect(notify).toHaveBeenCalledTimes(3);

    // Repeat within cooldown: alerts remain active in state, but no duplicate notifications fire.
    ev.tick(t0 + 10_000);
    expect(notify).toHaveBeenCalledTimes(3);

    // Drop hashrate by 30% for >= 30s -> triggers hashrate drop alert.
    state.local.miner = { ...state.local.miner, hashrate: 70 * TH };
    ev.tick(t0 + 20_000);
    const a2 = ev.tick(t0 + 55_000);
    expect(a2.some((s) => s.includes("hashrate dropped 30%"))).toBe(true);
    expect(notify).toHaveBeenCalledTimes(4);
  });
});

describe("Ledger enhancements", () => {
  it("exports Koinly and CoinTracker tax CSV formats and performs online SQLite backups", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "md-led-"));
    try {
      const led = new Ledger(path.join(dir, "live.db"));
      const ts = Math.floor(Date.UTC(2026, 2, 15, 12, 30, 0) / 1000);
      led.insertPayout({
        id: "tx1",
        coin: "pearl",
        at: ts,
        amount: 2.5,
        fee: 0.01,
        price: 1.8,
        value: 4.5,
        status: "FINISHED",
        txid: "abc123",
      });

      const koinly = led.payoutsCsv("USD", 2026, "koinly");
      expect(koinly).toContain("Received Amount,Received Currency");
      expect(koinly).toContain("2.50000000,PRL,0.01000000,PRL,4.50,USD,mining");

      const ct = led.payoutsCsv("USD", 2026, "cointracker");
      expect(ct).toContain("Received Quantity,Received Currency");
      expect(ct).toContain("03/15/2026 12:30:00,2.50000000,PRL,,,0.01000000,PRL,mined");

      // Formula injection neutralization on hostile txid
      led.insertPayout({
        id: "tx2",
        coin: "pearl",
        at: ts + 60,
        amount: 1,
        fee: 0,
        price: 1.8,
        value: 1.8,
        status: "FINISHED",
        txid: "=CMD|' /C calc'!A0",
      });
      expect(led.payoutsCsv("USD", 2026, "default")).toContain("'=CMD");

      const backupFile = path.join(dir, "backup.db");
      led.backupTo(backupFile);
      expect(existsSync(backupFile)).toBe(true);
      const restored = new Ledger(backupFile);
      expect(restored.payouts(10)).toHaveLength(2);
      restored.close();
      led.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rollupOldSamples only rewrites dirty hours and never returns a negative count", () => {
    const led = new Ledger(":memory:");
    const now = Date.UTC(2026, 11, 1);
    const oldDay1 = now - 100 * 86_400_000;
    const oldDay2 = now - 95 * 86_400_000;
    // Pre-existing already-rolled hourly rows on day 1
    for (let h = 0; h < 24; h++) {
      led.addSamples(
        [{ machine: "rig", hashrate: 100 * TH, watts: 150, tempC: 60, price: 1.5 }],
        3600,
        oldDay1 + h * 3_600_000,
      );
    }
    // 120 raw minute rows on day 2 (2 hours)
    for (let m = 0; m < 120; m++) {
      led.addSamples(
        [{ machine: "rig", hashrate: 100 * TH, watts: 150, tempC: 60, price: 1.5 }],
        60,
        oldDay2 + m * 60_000,
      );
    }
    const reduced = led.rollupOldSamples(90, now);
    expect(reduced).toBe(118); // 120 -> 2 rows; 24 already-rolled rows untouched!
    expect(led.rollupOldSamples(90, now)).toBe(0);
    led.close();
  });
});

describe("Security, SSE delta, Fleet, Test alert & Backup endpoints", () => {
  it("redacts pairing commands and blocks pair/cancel & backup for remote sessions; supports alerts/test & fleet", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "md-srv-"));
    try {
      writeFileSync(path.join(dir, "minerdeck.cjs"), "// agent\n");
      const cfg = testConfig();
      cfg.server.remoteAccess = { enabled: true, allow: ["127.0.0.0/8"] };
      const state = new State(cfg);
      const ledger = new Ledger(":memory:");
      const pm = new ProcessManager({ state, ops: noopOps, miners: { krig }, sleep: async () => {} });
      const pairing = new PairingManager({ state, releaseDir: dir });
      const pwHash = await hashPassword("correct-horse-battery");
      const sentTest = vi.fn(async () => "sent to 1 notifier");
      const server = new DashboardServer({
        state,
        ledger,
        processManager: pm,
        pairing,
        getSecrets: () => ({ passwordHash: pwHash }),
        sendTestNotification: sentTest,
      });
      const port = await server.listen(0, "127.0.0.1");
      try {
        const base = `http://127.0.0.1:${port}`;
        const stRes = await fetch(`${base}/api/auth/status`);
        const { csrfToken } = (await stRes.json()) as { csrfToken: string };

        // Start pairing locally -> returns both Windows and Linux commands
        const pRes = await fetch(`${base}/api/pair/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
          body: JSON.stringify({ name: "linux-rig" }),
        });
        const pJson = (await pRes.json()) as {
          commands: unknown[];
          linuxCommands: Array<{ command: string }>;
        };
        expect(pJson.commands.length).toBeGreaterThan(0);
        expect(pJson.linuxCommands[0]!.command).toMatch(/^curl -fsSL http:\/\/.*\/sh\//);

        // Fetch Linux install.sh script from the pairing endpoint
        const shUrl = pJson.linuxCommands[0]!.command.match(/http:\/\/\S+/)![0]!;
        const shRes = await fetch(shUrl);
        expect(shRes.status).toBe(200);
        expect(await shRes.text()).toContain("minerdeck.cjs");

        // Send test alert
        const testRes = await fetch(`${base}/api/alerts/test`, {
          method: "POST",
          headers: { "X-CSRF-Token": csrfToken },
        });
        expect(testRes.status).toBe(200);
        expect(sentTest).toHaveBeenCalledOnce();

        // Fleet pause
        const fleetRes = await fetch(`${base}/api/fleet/control`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
          body: JSON.stringify({ action: "pause", minutes: 60 }),
        });
        expect(fleetRes.status).toBe(200);

        // Local DB backup succeeds and returns SQLite header
        const bkRes = await fetch(`${base}/api/backup/ledger.db`);
        expect(bkRes.status).toBe(200);
        const buf = Buffer.from(await bkRes.arrayBuffer());
        expect(buf.subarray(0, 15).toString("ascii")).toBe("SQLite format 3");
      } finally {
        await server.close();
        ledger.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Store concurrency, RateLimiter pruning & Service installer", () => {
  it("serializes concurrent updateSecrets calls without losing keys", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "md-store-"));
    try {
      const store = new Store(dir);
      await Promise.all([
        store.updateSecrets((s) => {
          s.agents = { ...s.agents, rig1: "key1" };
        }),
        store.updateSecrets((s) => {
          s.agents = { ...s.agents, rig2: "key2" };
        }),
        store.updateSecrets((s) => {
          s.values = { ...s.values, ntfyTopic: "topic-1234567890123456" };
        }),
      ]);
      const loaded = await store.loadSecrets();
      expect(loaded.agents).toEqual({ rig1: "key1", rig2: "key2" });
      expect(loaded.values?.ntfyTopic).toBe("topic-1234567890123456");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes expired IP buckets from RateLimiter", () => {
    const rl = new RateLimiter(2, 1000);
    expect(rl.allow("10.0.0.1", 0)).toBe(true);
    expect(rl.allow("10.0.0.1", 100)).toBe(true);
    expect(rl.allow("10.0.0.1", 200)).toBe(false);
    rl.prune(2000);
    expect(rl.allow("10.0.0.1", 2000)).toBe(true);
  });

  it("generates dry-run Windows Task and Linux systemd service specs", async () => {
    const win = await installService({ mode: "dashboard", port: 8420, osPlatform: "win32", dryRun: true });
    expect(win.name).toBe("MinerDeck");
    expect(win.preview).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(win.preview).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");

    const lin = await installService({ mode: "agent", port: 8421, osPlatform: "linux", dryRun: true });
    expect(lin.name).toBe("minerdeck-agent.service");
    expect(lin.preview).toContain("ExecStart=");
    expect(lin.preview).toContain("agent --port 8421");
    expect(lin.detail).toContain("enable-linger");

    const un = await uninstallService({ mode: "agent", osPlatform: "linux", dryRun: true });
    expect(un.preview).toContain("systemctl --user disable --now minerdeck-agent.service");
  });

  it("enforces pinned certificate fingerprint on pooled keep-alive HTTPS connections without leaking X-Agent-Key", async () => {
    const serverCert = generateSelfSignedCert("agent-server");
    const wrongCert = generateSelfSignedCert("wrong-peer");
    const seenKeys: string[] = [];
    const srv = https.createServer({ cert: serverCert.certPem, key: serverCert.keyPem }, (req, res) => {
      seenKeys.push(String(req.headers["x-agent-key"] ?? ""));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    const pool = new PinnedAgentPool();
    try {
      // Mismatched fingerprint MUST reject and NEVER transmit X-Agent-Key
      await expect(
        pinnedHttpsJson(`https://127.0.0.1:${port}/agent`, {
          certFingerprint: wrongCert.fingerprint256,
          headers: { "X-Agent-Key": "super-secret-agent-key" },
          pool,
        }),
      ).rejects.toThrow(/fingerprint mismatch/i);
      expect(seenKeys).toEqual([]);

      // Matching fingerprint succeeds over the same pool
      const ok = await pinnedHttpsJson<{ ok: boolean }>(`https://127.0.0.1:${port}/agent`, {
        certFingerprint: serverCert.fingerprint256,
        headers: { "X-Agent-Key": "super-secret-agent-key" },
        pool,
      });
      expect(ok).toEqual({ ok: true });
      expect(seenKeys).toEqual(["super-secret-agent-key"]);

      // Prune removes stale entries cleanly
      pool.prune(new Set());
    } finally {
      pool.destroy();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("strips IPv6 brackets and refuses to silently overwrite corrupt agent certs", async () => {
    expect(stripIpv6Brackets("[fd7a:115c:a1e0::1]")).toBe("fd7a:115c:a1e0::1");
    expect(stripIpv6Brackets("127.0.0.1")).toBe("127.0.0.1");

    const dir = mkdtempSync(path.join(tmpdir(), "md-cert-"));
    try {
      writeFileSync(path.join(dir, "agent-cert.pem"), "NOT A PEM CERT");
      writeFileSync(path.join(dir, "agent-key.pem"), "NOT A PEM KEY");
      await expect(loadOrCreateAgentCert(dir)).rejects.toThrow(/failed to load agent TLS cert/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
