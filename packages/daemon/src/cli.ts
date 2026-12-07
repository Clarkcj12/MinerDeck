#!/usr/bin/env node
/**
 * MinerDeck CLI entrypoint:
 *   minerdeck                               Run dashboard + collectors + watchdog + HTTP/SSE server
 *   minerdeck --demo [--port 8420]          Run simulated demo mode (no GPU/miner/wallet needed)
 *   minerdeck agent [--port 8421]           Run remote rig agent over pinned HTTPS
 *   minerdeck set-password                  Set password hash in secrets.json (for remote access)
 *   minerdeck metrics-token                 Create/rotate the bearer token for remote /metrics scrapes
 *   minerdeck import-minedash <db> [--coin] Import history & payouts from MineDash SQLite DB
 *   minerdeck schema                        Print minerdeck.json JSON Schema to stdout
 */
import { createCoinbase, createNtfy, createNvidiaSmi, miners, pools } from "@minerdeck/adapters";
import { configJsonSchema, parseConfig, type Config, type Notifier } from "@minerdeck/core";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { AgentPoller, AgentServer } from "./agent.js";
import { hashPassword } from "./auth.js";
import { cmdMetricsToken } from "./metrics-token.js";
import { Autotune } from "./autotune.js";
import { Collectors } from "./collectors.js";
import { startDemo } from "./demo.js";
import { exec, httpGet, httpPost, readTail } from "./io.js";
import { Ledger } from "./ledger.js";
import { PairingManager } from "./pairing.js";
import { ProcessManager, defaultOps } from "./process.js";
import { DashboardServer } from "./server.js";
import { SetupServer } from "./setup.js";
import { State } from "./state.js";
import { Store, type Secrets } from "./store.js";
import { loadOrCreateAgentCert } from "./tls.js";
import { AlertChecker } from "./alerts.js";
import { Watchdog } from "./watchdog.js";

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function findWebDist(): string | undefined {
  const candidates = [
    path.join(import.meta.dirname, "web"),
    path.resolve(import.meta.dirname, "../../web/dist"),
    path.join(path.dirname(process.execPath), "web"),
  ];
  return candidates.find((p) => existsSync(path.join(p, "index.html")));
}

function makeNotifiers(cfg: State["config"], secrets: Secrets): Notifier[] {
  const out: Notifier[] = [];
  for (const n of cfg.notifiers) {
    if (n.type === "ntfy") {
      const topic = secrets.values?.[n.topicSecret];
      if (!topic) continue;
      out.push(createNtfy({ server: n.server, topic, post: httpPost }));
    }
  }
  return out;
}

async function cmdSetPassword(store: Store): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const pw = (await rl.question("Enter remote-access password (min 8 chars): ")).trim();
    const hash = await hashPassword(pw);
    await store.updateSecrets((s) => {
      s.passwordHash = hash;
    });
    console.log(`Password hash saved to ${store.secretsPath}`);
  } finally {
    rl.close();
  }
}

async function cmdImportMinedash(store: Store, dbFile: string, coin: string): Promise<void> {
  const ledger = new Ledger(path.join(store.dataDir, "minerdeck.db"));
  try {
    const res = ledger.importMinedash(dbFile, coin);
    console.log(`Imported ${res.payouts} payouts and ${res.samples} samples into ${store.dataDir}`);
  } finally {
    ledger.close();
  }
}

async function cmdAgentInit(store: Store, args: string[], port: number): Promise<void> {
  const name = flagValue(args, "--name") ?? "rig";
  const coin = flagValue(args, "--coin") ?? "pearl";
  const wallet = flagValue(args, "--wallet") ?? "";
  const poolAdapter = flagValue(args, "--pool") ?? "kryptex";
  const poolUrl = flagValue(args, "--pool-url") ?? "stratum+ssl://prl.kryptex.network:8048";
  const minerAdapter = flagValue(args, "--miner") ?? "krig";
  const exePath = flagValue(args, "--exe") ?? "";
  const pricePerKwh = Number(flagValue(args, "--price-per-kwh") ?? "0.15") || 0.15;
  const force = args.includes("--force");

  let cfg = await store.loadConfig();
  if (!cfg || force) {
    cfg = parseConfig({
      version: 1,
      coin,
      currency: "USD",
      wallet,
      pool: { adapter: poolAdapter },
      electricity: { pricePerKwh },
      machine: {
        name,
        autostartProfile: "default",
        profiles: {
          default: {
            name: minerAdapter === "bzminer" ? "BzMiner stock" : "KRig stock",
            miner: minerAdapter,
            exePath,
            pool: { adapter: poolAdapter, url: poolUrl },
            worker: name,
            ...(minerAdapter === "bzminer"
              ? { logPath: path.join(path.dirname(exePath), "bzminer.worker.log") }
              : {}),
          },
        },
      },
    });
    await store.saveConfig(cfg);
  }
  let secrets = await store.loadSecrets();
  if (!secrets.agentKey) {
    secrets = await store.updateSecrets((s) => {
      s.agentKey = randomBytes(24).toString("base64url");
    });
  }
  const cert = await loadOrCreateAgentCert(store.dataDir, cfg.machine.name);
  console.log(
    JSON.stringify({
      name: cfg.machine.name,
      port,
      fingerprint256: cert.fingerprint256,
      agentKey: secrets.agentKey,
    }),
  );
}

async function cmdAgent(store: Store, port: number): Promise<void> {
  const cfg = await store.loadConfig();
  if (!cfg) {
    console.error(`No config found at ${store.configPath}. Create minerdeck.json first.`);
    process.exit(1);
  }
  let secrets = await store.loadSecrets();
  if (!secrets.agentKey) {
    secrets = await store.updateSecrets((s) => {
      s.agentKey = randomBytes(24).toString("base64url");
    });
    console.log(`Generated new agent key in ${store.secretsPath}`);
  }
  const cert = await loadOrCreateAgentCert(store.dataDir, cfg.machine.name);
  const state = new State(cfg);
  const ops = defaultOps();
  const pm = new ProcessManager({ state, ops, miners });
  const autotune = new Autotune({
    state,
    startWithClocks: async (k, clocks) => pm.start(k, clocks),
    saveConfig: (c) => store.saveConfig(c),
  });
  const pool = pools[cfg.pool.adapter];
  if (!pool) throw new Error(`unknown pool adapter "${cfg.pool.adapter}"`);
  const price = createCoinbase();
  const collectors = new Collectors({
    state,
    http: httpGet,
    readTail,
    miners,
    pool,
    price,
    sensors: [createNvidiaSmi(exec)],
  });
  const watchdog = new Watchdog({
    state,
    restart: (p) => pm.control({ start: p }, "watchdog"),
    stop: (_reason, actor) => pm.control("stop", actor),
    tuning: () => autotune.running,
    startedAt: Date.now(),
  });

  const server = new AgentServer({
    state,
    cert,
    agentKey: secrets.agentKey!,
    processManager: pm,
    autotune,
  });
  const bound = await server.listen(port);
  collectors.start();
  const wdTimer = setInterval(() => watchdog.tick(), 2_000);

  console.log(`MinerDeck agent "${cfg.machine.name}" listening on https://0.0.0.0:${bound}`);
  console.log(`Certificate SHA-256 fingerprint: ${cert.fingerprint256}`);
  console.log(`Agent key stored in: ${store.secretsPath}`);

  const shutdown = async () => {
    clearInterval(wdTimer);
    collectors.stop();
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function cmdDashboard(store: Store, portOverride?: number): Promise<void> {
  const loaded = await store.loadConfig();
  const cfg: Config =
    loaded ??
    (await new Promise<Config>((resolve, reject) => {
      const webDistDir = findWebDist();
      const setup = new SetupServer({
        store,
        ...(webDistDir ? { webDistDir } : {}),
        onConfigured: (saved) => {
          void setup.close().then(() => resolve(saved));
        },
      });
      void setup
        .listen(portOverride ?? 8420)
        .then((p) => {
          console.log(`No config found at ${store.configPath}.`);
          console.log(
            `Open http://127.0.0.1:${p}/ to complete first-run setup (or run \`minerdeck --demo\`).`,
          );
        })
        .catch(reject);
      process.once("SIGINT", () => void setup.close().then(() => process.exit(0)));
    }));
  let secrets = await store.loadSecrets();
  const ledger = new Ledger(path.join(store.dataDir, "minerdeck.db"));
  const state = new State(cfg);
  const ops = defaultOps();
  const notifiers = makeNotifiers(cfg, secrets);
  const notify = (title: string, message: string, priority: 3 | 4 | 5) => {
    for (const n of notifiers)
      void n
        .send({ title, message, priority })
        .catch((e: unknown) =>
          state.log(`notification failed (${title}): ${e instanceof Error ? e.message : String(e)}`),
        );
  };

  const pm = new ProcessManager({
    state,
    ops,
    miners,
    audit: (actor, action, detail, result) => ledger.audit(actor, action, detail, result),
  });
  const autotune = new Autotune({
    state,
    startWithClocks: async (k, clocks) => pm.start(k, clocks),
    saveConfig: (c) => store.saveConfig(c),
    notify: (title, msg) => notify(title, msg, 3),
  });
  const pool = pools[cfg.pool.adapter];
  if (!pool) throw new Error(`unknown pool adapter "${cfg.pool.adapter}"`);
  const price = createCoinbase(undefined, cfg.price.symbols);
  const collectors = new Collectors({
    state,
    http: httpGet,
    readTail,
    miners,
    pool,
    price,
    sensors: [createNvidiaSmi(exec)],
  });
  const agents = new AgentPoller({ state, getSecrets: () => secrets });
  const watchdog = new Watchdog({
    state,
    restart: (p) => pm.control({ start: p }, "watchdog"),
    stop: (_reason, actor) => pm.control("stop", actor),
    notify,
    tuning: () => autotune.running,
    startedAt: Date.now(),
  });
  const alertChecker = new AlertChecker({ state, notify, tuning: () => autotune.running });

  const webDistDir = findWebDist();
  const updateAgentKeys = async (keys: Record<string, string>) => {
    secrets = await store.updateSecrets((s) => {
      s.agents = { ...s.agents, ...keys };
    });
  };
  const pairing = new PairingManager({
    state,
    saveConfig: (next) => store.saveConfig(next),
    updateAgentKeys,
    onPaired: (name, url) => {
      ledger.audit("local", "pair:complete", `${name} (${url})`, "ok");
      void agents.pollAll({ fresh: true });
    },
  });
  const server = new DashboardServer({
    state,
    ledger,
    processManager: pm,
    autotune,
    agents,
    pairing,
    getSecrets: () => secrets,
    saveConfig: (next) => store.saveConfig(next),
    updateAgentKeys,
    ...(webDistDir ? { webDistDir } : {}),
  });

  // Bind HTTP port before starting collectors so a duplicate instance exits cleanly
  const bound = await server.listen(portOverride);
  collectors.start();
  agents.start();

  const wdTimer = setInterval(() => {
    watchdog.tick();
    alertChecker.tick();
  }, 2_000);
  let lastRollup = 0;
  const sampleTimer = setInterval(() => {
    const snap = state.snapshot();
    const rows = snap.machines
      .filter((m) => m.source !== "pool" && m.hashrate > 0)
      .map((m) => ({
        machine: m.name,
        hashrate: m.hashrate,
        watts: m.watts,
        tempC: m.tempC,
        price: snap.price?.price ?? null,
        coinsPerDay: m.coinsPerDay || null,
      }));
    if (rows.length) {
      ledger.addSamples(rows, 60);
      if (Date.now() - lastRollup > 86_400_000) {
        ledger.rollupOldSamples(90);
        lastRollup = Date.now();
      }
      server.invalidateLedgerCache();
    }
  }, 60_000);

  const syncPayouts = async () => {
    try {
      const fresh = await ledger.syncPayouts({
        pool,
        price,
        coin: cfg.coin,
        wallet: cfg.wallet,
        currency: cfg.currency,
        http: httpGet,
      });
      for (const p of fresh) {
        state.log(`payout received: ${p.amount.toFixed(4)} ${cfg.coin.toUpperCase()}`);
        notify(
          "Payout received",
          `${p.amount.toFixed(4)} ${cfg.coin.toUpperCase()}${p.value != null ? ` = $${p.value.toFixed(2)}` : ""}`,
          3,
        );
      }
      server.invalidateLedgerCache();
    } catch (e) {
      state.log(`payout sync failed: ${(e as Error).message}`);
    }
  };
  void syncPayouts();
  const payoutTimer = setInterval(() => void syncPayouts(), 600_000);

  const host = cfg.server.remoteAccess.enabled ? "0.0.0.0" : "127.0.0.1";
  console.log(`MinerDeck listening on http://${host}:${bound}/`);

  const shutdown = async () => {
    clearInterval(wdTimer);
    clearInterval(sampleTimer);
    clearInterval(payoutTimer);
    collectors.stop();
    agents.stop();
    await server.close();
    ledger.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dataDir = flagValue(args, "--data-dir");
  const store = new Store(dataDir);
  const portFlag = flagValue(args, "--port");
  const port = portFlag ? Number(portFlag) : undefined;

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  minerdeck [--data-dir <dir>] [--port <n>]
  minerdeck --demo [--port <n>]
  minerdeck agent [--data-dir <dir>] [--port 8421]
  minerdeck set-password [--data-dir <dir>]
  minerdeck metrics-token [--data-dir <dir>]
  minerdeck import-minedash <minedash.db> [--coin pearl] [--data-dir <dir>]
  minerdeck schema`);
    return;
  }

  if (args[0] === "schema") {
    console.log(JSON.stringify(configJsonSchema(), null, 2));
    return;
  }

  if (args.includes("--demo")) {
    const webDistDir = findWebDist();
    const demo = await startDemo({
      ...(port ? { port } : {}),
      ...(webDistDir ? { webDistDir } : {}),
    });
    console.log(`MinerDeck DEMO listening on http://127.0.0.1:${demo.port}/`);
    process.on("SIGINT", () => void demo.stop().then(() => process.exit(0)));
    process.on("SIGTERM", () => void demo.stop().then(() => process.exit(0)));
    return;
  }

  if (args[0] === "set-password") {
    await cmdSetPassword(store);
    return;
  }

  if (args[0] === "metrics-token") {
    await cmdMetricsToken(store, port);
    return;
  }

  if (args[0] === "import-minedash") {
    const dbFile = args[1];
    if (!dbFile) {
      console.error("usage: minerdeck import-minedash <path-to-minedash.db> [--coin pearl]");
      process.exit(64);
    }
    await cmdImportMinedash(store, dbFile, flagValue(args, "--coin") ?? "pearl");
    return;
  }

  if (args[0] === "agent") {
    if (args.includes("--init")) {
      await cmdAgentInit(store, args, port ?? 8421);
      return;
    }
    await cmdAgent(store, port ?? 8421);
    return;
  }

  await cmdDashboard(store, port);
}

void main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
