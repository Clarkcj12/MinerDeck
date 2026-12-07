/**
 * Zero-hardware demo mode (`minerdeck --demo`): simulates a desktop RTX 5070 + laptop agent,
 * live price ticks, 24h SQLite history, and recent payouts so contributors and users can explore
 * the API and UI in seconds without a GPU, miner binary, or wallet.
 */
import { miners } from "@minerdeck/adapters";
import { parseConfig, type Config } from "@minerdeck/core";
import { AlertEvaluator } from "./alerts.js";
import { Autotune } from "./autotune.js";
import { Ledger } from "./ledger.js";
import { ProcessManager, type ProcessOps, type ProcInfo } from "./process.js";
import { DashboardServer } from "./server.js";
import { AGENT_PROTOCOL_VERSION, DAEMON_VERSION, State } from "./state.js";

const TH = 1e12;

export function demoConfig(port = 8420): Config {
  return parseConfig({
    version: 1,
    coin: "pearl",
    currency: "USD",
    wallet: "prl1DEMO000000000000000000000000000000000000000000000000000000",
    pool: { adapter: "kryptex" },
    price: { adapter: "coinbase" },
    electricity: {
      pricePerKwh: 0.176,
      heating: { offsetFraction: 0.4, months: [11, 12, 1, 2, 3] },
    },
    server: { port, remoteAccess: { enabled: false, allow: ["100.64.0.0/10"] } },
    machine: {
      name: "desktop-demo",
      group: "office",
      hardwareCost: 650,
      autostartProfile: "tuned",
      profiles: {
        tuned: {
          name: "KRig tuned (everyday)",
          miner: "krig",
          exePath: "/demo/krig-miner",
          pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
          worker: "rtx5070-krig",
          clocks: { coreLockMHz: 2692, coreOffsetMHz: 300, memLockMHz: 405 },
        },
        stock: {
          name: "KRig stock (full power)",
          miner: "krig",
          exePath: "/demo/krig-miner",
          pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
          worker: "rtx5070-krig",
          clocks: { coreOffsetMHz: 0, memOffsetMHz: 0 },
        },
        bz: {
          name: "BzMiner tuned",
          miner: "bzminer",
          exePath: "/demo/bzminer",
          pool: { adapter: "kryptex", url: "stratum+tcp://prl-us.kryptex.network:7048" },
          worker: "rtx5070",
          clocks: { coreLockMHz: 2752 },
        },
      },
    },
  });
}

export interface DemoHandle {
  port: number;
  server: DashboardServer;
  state: State;
  ledger: Ledger;
  stop: () => Promise<void>;
}

export async function startDemo(opts: { port?: number; webDistDir?: string } = {}): Promise<DemoHandle> {
  const cfg = demoConfig(opts.port && opts.port > 0 ? opts.port : 8420);
  const state = new State(cfg);
  const ledger = new Ledger(":memory:");

  let runningProcs: ProcInfo[] = [{ pid: 1001, ppid: 1, name: "krig-miner" }];
  let nextPid = 1002;
  const ops: ProcessOps = {
    async launch(spec) {
      const pid = nextPid++;
      runningProcs = [{ pid, ppid: 1, name: spec.exe.split(/[\\/]/).pop() ?? "krig-miner" }];
      return pid;
    },
    async list() {
      return runningProcs;
    },
    async interrupt(pid) {
      runningProcs = runningProcs.filter((p) => p.pid !== pid);
      return true;
    },
    async forceKill(pid) {
      runningProcs = runningProcs.filter((p) => p.pid !== pid);
    },
    async resetClocks() {},
  };

  const pm = new ProcessManager({
    state,
    ops,
    miners,
    audit: (actor, action, detail, result) => ledger.audit(actor, action, detail, result),
    sleep: async () => {},
  });
  const autotune = new Autotune({
    state,
    startWithClocks: async (k, clocks) => pm.start(k, clocks),
    saveConfig: async () => {},
    sleep: async () => {},
  });
  const alertEval = new AlertEvaluator({ state });

  // Seed realistic pool, price, 24h sample history, and 5 payouts
  const nowMs = Date.now();
  let spot = 1.72;
  let accepted = 412;
  state.pool.network = {
    coin: "pearl",
    hashrate: 1.55e19,
    blockTimeSec: 194,
    blockReward: 2150,
    poolFee: 0.03,
    height: 182_450,
  };
  state.pool.account = {
    coin: "pearl",
    confirmed: 0.684,
    unconfirmed: 0.241,
    payoutThreshold: 1,
    maturationSec: 19_400,
    payoutRun: { everyMinutes: 60, atMinute: 9 },
    rewardLast7d: 6.82,
    totalPaid: 42.15,
  };
  state.pool.workers = [
    {
      name: "rtx5070-krig",
      online: true,
      hashrate30m: 121.4 * TH,
      hashrate3h: 120.8 * TH,
      hashrate24h: 121.1 * TH,
      valid: 412,
      stale: 1,
      invalid: 0,
      lastShareAt: new Date(nowMs - 15_000),
      agent: "krig/1.8.2",
    },
    {
      name: "laptop",
      online: true,
      hashrate30m: 58.2 * TH,
      hashrate3h: 57.9 * TH,
      hashrate24h: 58.0 * TH,
      valid: 198,
      stale: 0,
      invalid: 0,
      lastShareAt: new Date(nowMs - 22_000),
      agent: "krig/1.8.2",
    },
  ];
  state.local.activeProfile = "tuned";
  state.price = {
    quote: {
      symbol: "PEARL-USD",
      price: spot,
      bid: spot - 0.004,
      ask: spot + 0.004,
      change24h: 0.034,
      at: new Date(nowMs),
      source: "Coinbase (demo)",
    },
    live: true,
    error: null,
  };

  for (let i = 288; i >= 1; i--) {
    const t = nowMs - i * 300_000;
    const wave = Math.sin(i / 18) * 1.4;
    ledger.addSamples(
      [
        {
          machine: "desktop-demo",
          hashrate: (121.5 + wave) * TH,
          watts: 141 + wave * 0.8,
          tempC: 58,
          price: 1.7,
          coinsPerDay: 0.72,
        },
        {
          machine: "laptop",
          hashrate: (58.0 + wave * 0.5) * TH,
          watts: 86,
          tempC: 67,
          price: 1.7,
          coinsPerDay: 0.34,
        },
      ],
      300,
      t,
    );
  }
  for (let d = 5; d >= 1; d--) {
    const ts = Math.floor((nowMs - d * 86_400_000) / 1000);
    const px = 1.65 + (5 - d) * 0.02;
    ledger.insertPayout({
      id: `demo-tx-${d.toString().padStart(2, "0")}`,
      coin: "pearl",
      at: ts,
      amount: 1.04,
      fee: 0,
      price: px,
      value: Math.round(1.04 * px * 1e6) / 1e6,
      status: "FINISHED",
      txid: `demo00000000000000000000000000000000000000000000000000000000000${d}`,
    });
  }

  const tick = () => {
    const now = Date.now();
    spot = Math.max(0.5, Number((spot + (Math.random() - 0.495) * 0.008).toFixed(4)));
    state.price.quote = {
      symbol: "PEARL-USD",
      price: spot,
      bid: Number((spot - 0.004).toFixed(4)),
      ask: Number((spot + 0.004).toFixed(4)),
      change24h: Number((spot / 1.66 - 1).toFixed(4)),
      at: new Date(now),
      source: "Coinbase (demo)",
    };
    const isRunning = runningProcs.length > 0;
    if (isRunning) {
      const prof = state.local.activeProfile;
      const baseTh = prof === "stock" ? 129.1 : prof === "bz" ? 120.4 : 121.6;
      const baseW = prof === "stock" ? 212 : prof === "bz" ? 176 : 140;
      const jitter = (Math.random() - 0.5) * 1.2;
      if (Math.random() < 0.25) accepted++;
      state.local.miner = {
        miner: prof === "bz" ? "bzminer" : "krig",
        version: prof === "bz" ? "100.81" : "1.8.2",
        hashrate: (baseTh + jitter) * TH,
        accepted,
        rejected: 0,
        stale: 1,
      };
      state.local.devFee = prof === "bz" ? 0.02 : 0;
      state.local.gpus = [
        {
          index: 0,
          name: "NVIDIA GeForce RTX 5070 (Demo)",
          watts: Number((baseW + jitter * 0.7).toFixed(1)),
          tempC: prof === "stock" ? 67 : 58,
          memTempC: prof === "stock" ? 76 : 66,
          fanPct: prof === "stock" ? 62 : 48,
          coreMHz: prof === "stock" ? 2835 : 2692,
          memMHz: 405,
          utilPct: 100,
          vendor: "nvidia",
        },
      ];
      state.local.wallWatts = Number(((baseW + jitter * 0.7) * 1.15).toFixed(1));
      state.local.powerSource = "wall";
      state.pushHistory(now);
    } else {
      state.local.miner = null;
      state.local.wallWatts = 28;
      state.local.powerSource = "wall";
      state.local.gpus = [
        {
          index: 0,
          name: "NVIDIA GeForce RTX 5070 (Demo)",
          watts: 14,
          tempC: 34,
          coreMHz: 210,
          memMHz: 405,
          utilPct: 0,
          vendor: "nvidia",
        },
      ];
    }
    state.agents.set("laptop", {
      protocolVersion: AGENT_PROTOCOL_VERSION,
      version: DAEMON_VERSION,
      uptimeSec: Math.floor((now - state.startedAt) / 1000) + 14_200,
      sentAt: now - 5,
      pollLatencyMs: 12,
      clockSkewMs: 1,
      name: "laptop",
      worker: "laptop",
      miner: {
        miner: "krig",
        version: "1.8.2",
        hashrate: (58.2 + (Math.random() - 0.5) * 0.6) * TH,
        accepted: 198,
        rejected: 0,
        stale: 0,
      },
      devFee: 0,
      gpus: [
        {
          index: 0,
          name: "RTX 4060 Laptop GPU (Demo)",
          watts: 86,
          tempC: 67,
          memTempC: 74,
          fanPct: 58,
          vendor: "nvidia",
        },
      ],
      wallWatts: 102,
      powerSource: "wall",
      profiles: { stock: "KRig stock", tuned: "KRig tuned (2100 MHz)" },
      activeProfile: "tuned",
      busy: null,
      seenAt: now,
    });
    alertEval.tick(now);
    state.changed();
  };

  tick();
  const timer = setInterval(tick, 2_000);
  state.log("demo mode started (simulated RTX 5070 + laptop agent)");

  const server = new DashboardServer({
    state,
    ledger,
    processManager: pm,
    autotune,
    getSecrets: () => ({}),
    sendTestNotification: async () => {
      state.log("test notification sent (demo mode)");
      return "test alert simulated (demo mode)";
    },
    ...(opts.webDistDir ? { webDistDir: opts.webDistDir } : {}),
  });
  const port = await server.listen(opts.port ?? 8420, "127.0.0.1");

  return {
    port,
    server,
    state,
    ledger,
    stop: async () => {
      clearInterval(timer);
      await server.close();
      ledger.close();
    },
  };
}
