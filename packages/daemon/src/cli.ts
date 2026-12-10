#!/usr/bin/env node
/**
 * MinerDeck CLI entrypoint:
 *   minerdeck                                         Run dashboard + collectors + watchdog + HTTP/SSE server
 *   minerdeck --demo [--port 8420]                    Run simulated demo mode (no GPU/miner/wallet needed)
 *   minerdeck agent [--port 8421]                     Run remote rig agent over pinned HTTPS
 *   minerdeck set-password                            Set password hash in secrets.json (for remote access)
 *   minerdeck metrics-token                           Create/rotate the bearer token for remote /metrics scrapes
 *   minerdeck import-minedash <db> [--coin]           Import history & payouts from MineDash SQLite DB
 *   minerdeck install-service [--agent] [--dry-run]   Install OS startup service (Windows Task / systemd)
 *   minerdeck uninstall-service [--agent] [--dry-run] Remove OS startup service
 *   minerdeck schema                                  Print minerdeck.json JSON Schema to stdout
 */
import {
  createAmdSmi,
  createNtfy,
  createPriceAdapter,
  createSmartPlug,
  createTelegram,
  createWebhook,
  miners,
  pools,
} from "@minerdeck/adapters";
import { configJsonSchema, formatFiat, parseConfig, type Config, type Notifier } from "@minerdeck/core";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { AgentPoller, AgentServer } from "./agent.js";
import { AlertChecker } from "./alerts.js";
import { hashPassword } from "./auth.js";
import { cmdMetricsToken } from "./metrics-token.js";
import { Autotune } from "./autotune.js";
import { Collectors } from "./collectors.js";
import { startDemo } from "./demo.js";
import { createNvidiaSmiStreamSensor, exec, httpGet, httpPost, readTail } from "./io.js";
import { Ledger } from "./ledger.js";
import { PairingManager } from "./pairing.js";
import { ProcessManager, defaultOps } from "./process.js";
import { DashboardServer } from "./server.js";
import { installService, uninstallService } from "./service.js";
import { SetupServer } from "./setup.js";
import { SleepInhibitor } from "./sleep-inhibit.js";
import { State } from "./state.js";
import { Store, type Secrets } from "./store.js";
import { loadOrCreateAgentCert } from "./tls.js";
import { Watchdog } from "./watchdog.js";

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function findWebDist(): string | undefined {
  const baseDir = import.meta.dirname || path.dirname(process.execPath);
  const candidates = [
    path.join(baseDir, "web"),
    path.resolve(baseDir, "../../web/dist"),
    path.join(path.dirname(process.execPath), "web"),
  ];
  return candidates.find((p) => existsSync(path.join(p, "index.html")));
}

function makeNotifiers(cfg: State["config"], secrets: Secrets, onWarn?: (msg: string) => void): Notifier[] {
  const out: Notifier[] = [];
  for (const n of cfg.notifiers) {
    try {
      if (n.type === "ntfy") {
        const topic = secrets.values?.[n.topicSecret];
        if (!topic) continue;
        out.push(createNtfy({ server: n.server, topic, post: httpPost }));
      } else if (n.type === "webhook") {
        const url = secrets.values?.[n.urlSecret];
        if (!url) continue;
        out.push(createWebhook({ url, format: n.format, post: httpPost }));
      } else if (n.type === "telegram") {
        const botToken = secrets.values?.[n.botTokenSecret];
        const chatId = secrets.values?.[n.chatIdSecret];
        if (!botToken || !chatId) continue;
        out.push(createTelegram({ botToken, chatId, post: httpPost }));
      }
    } catch (e) {
      onWarn?.(`notifier ${n.type} skipped: ${(e as Error).message}`);
    }
  }
  return out;
}

function validateKnownAdapters(cfg: Config): string[] {
  const issues: string[] = [];
  if (!Object.hasOwn(pools, cfg.pool.adapter)) {
    issues.push(`pool.adapter: unknown pool adapter "${cfg.pool.adapter}"`);
  }
  try {
    createPriceAdapter(cfg.price.adapter, cfg.price.symbols);
  } catch (e) {
    issues.push(`price.adapter: ${(e as Error).message}`);
  }
  for (const [k, p] of Object.entries(cfg.machine.profiles)) {
    if (!Object.hasOwn(miners, p.miner)) {
      issues.push(`machine.profiles.${k}.miner: unknown miner adapter "${p.miner}"`);
    }
  }
  return issues;
}

function makeLocalSensors() {
  return process.platform === "win32"
    ? [createNvidiaSmiStreamSensor(2)]
    : [createNvidiaSmiStreamSensor(2), createAmdSmi(exec)];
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
            name:
              minerAdapter === "bzminer"
                ? "BzMiner stock"
                : `${miners[minerAdapter]?.displayName ?? minerAdapter} stock`,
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
  const price = createPriceAdapter(cfg.price.adapter, cfg.price.symbols);
  const powerMeter = cfg.machine.powerMeter ? createSmartPlug(cfg.machine.powerMeter) : null;
  const collectors = new Collectors({
    state,
    http: httpGet,
    readTail,
    miners,
    pool,
    price,
    sensors: makeLocalSensors(),
    powerMeter,
  });
  const watchdog = new Watchdog({
    state,
    restart: (p, _reason, actor) => pm.control({ start: p }, actor ?? "watchdog"),
    stop: (_reason, actor) => pm.control("stop", actor),
    tuning: () => autotune.running,
    startedAt: Date.now(),
  });
  const alertChecker = new AlertChecker({ state, tuning: () => autotune.running });
  const sleepInhibitor = new SleepInhibitor({ state, tuning: () => autotune.running });

  const server = new AgentServer({
    state,
    cert,
    agentKey: secrets.agentKey!,
    processManager: pm,
    autotune,
  });
  const bound = await server.listen(port);
  collectors.start();
  sleepInhibitor.tick();
  const wdTimer = setInterval(() => {
    watchdog.tick();
    alertChecker.tick();
    sleepInhibitor.tick();
  }, 2_000);

  console.log(`MinerDeck agent "${cfg.machine.name}" listening on https://0.0.0.0:${bound}`);
  console.log(`Certificate SHA-256 fingerprint: ${cert.fingerprint256}`);
  console.log(`Agent key stored in: ${store.secretsPath}`);

  const shutdown = async () => {
    clearInterval(wdTimer);
    sleepInhibitor.stop();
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
  let notifiers = makeNotifiers(cfg, secrets, (m) => state.log(m));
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
  const initialPool = pools[cfg.pool.adapter];
  if (!initialPool) throw new Error(`unknown pool adapter "${cfg.pool.adapter}"`);
  let pool = initialPool;
  let price = createPriceAdapter(cfg.price.adapter, cfg.price.symbols);
  let powerMeter = cfg.machine.powerMeter ? createSmartPlug(cfg.machine.powerMeter) : null;
  const collectors = new Collectors({
    state,
    http: httpGet,
    readTail,
    miners,
    pool,
    price,
    sensors: makeLocalSensors(),
    powerMeter,
  });
  const agents = new AgentPoller({ state, getSecrets: () => secrets });
  const watchdog = new Watchdog({
    state,
    restart: (p, _reason, actor) => pm.control({ start: p }, actor ?? "watchdog"),
    stop: (_reason, actor) => pm.control("stop", actor),
    notify,
    tuning: () => autotune.running,
    startedAt: Date.now(),
  });
  const alertChecker = new AlertChecker({ state, notify, tuning: () => autotune.running });
  const sleepInhibitor = new SleepInhibitor({ state, tuning: () => autotune.running });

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
  let hbTimer: NodeJS.Timeout | null = null;
  const startHeartbeat = (c: Config) => {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
    if (!c.heartbeat) return;
    const ping = () => {
      const url = secrets.values?.[c.heartbeat!.urlSecret];
      if (!url) return;
      void fetch(url, { method: "GET", signal: AbortSignal.timeout(8_000) }).catch(() => undefined);
    };
    ping();
    hbTimer = setInterval(ping, c.heartbeat.intervalSec * 1000);
  };
  startHeartbeat(cfg);

  let prevAdapterKey = JSON.stringify({
    pool: cfg.pool.adapter,
    price: cfg.price.adapter,
    symbols: cfg.price.symbols ?? {},
    coin: cfg.coin,
    currency: cfg.currency,
  });
  let prevMeterKey = JSON.stringify(cfg.machine.powerMeter ?? null);
  const server = new DashboardServer({
    state,
    ledger,
    processManager: pm,
    autotune,
    agents,
    pairing,
    getSecrets: () => secrets,
    saveConfig: (next) => store.saveConfig(next),
    validateConfig: validateKnownAdapters,
    onConfigChanged: async (next) => {
      secrets = await store.loadSecrets();
      notifiers = makeNotifiers(next, secrets, (m) => state.log(m));
      startHeartbeat(next);
      sleepInhibitor.tick();
      const nextMeterKey = JSON.stringify(next.machine.powerMeter ?? null);
      if (nextMeterKey !== prevMeterKey) {
        prevMeterKey = nextMeterKey;
        powerMeter = next.machine.powerMeter ? createSmartPlug(next.machine.powerMeter) : null;
        collectors.reloadAdapters({ powerMeter });
      }
      const nextKey = JSON.stringify({
        pool: next.pool.adapter,
        price: next.price.adapter,
        symbols: next.price.symbols ?? {},
        coin: next.coin,
        currency: next.currency,
      });
      if (nextKey !== prevAdapterKey) {
        prevAdapterKey = nextKey;
        const nextPool = pools[next.pool.adapter];
        const nextPrice = createPriceAdapter(next.price.adapter, next.price.symbols);
        if (nextPool) pool = nextPool;
        price = nextPrice;
        collectors.reloadAdapters({ ...(nextPool ? { pool: nextPool } : {}), price: nextPrice });
      }
    },
    powerCycle: async () => {
      if (!powerMeter?.powerCycle) throw new Error("no smart plug configured");
      await powerMeter.powerCycle(httpGet);
      state.log(`triggered 5s smart-plug power cycle (${powerMeter.displayName})`);
      return "power-cycle triggered (5s)";
    },
    sendTestNotification: async () => {
      if (!notifiers.length) {
        return "no notifiers configured (add ntfy, webhook, or telegram in config + secrets.json)";
      }
      const results = await Promise.allSettled(
        notifiers.map((n) =>
          n.send({
            title: "MinerDeck test alert",
            message: `Alerts are working on ${state.config.machine.name}.`,
            priority: 3,
          }),
        ),
      );
      const ok = results.filter((r) => r.status === "fulfilled").length;
      const failed = results.length - ok;
      return failed === 0
        ? `sent to ${ok} notifier${ok === 1 ? "" : "s"}`
        : `sent to ${ok}/${results.length} notifiers (${failed} failed)`;
    },
    updateAgentKeys,
    ...(webDistDir ? { webDistDir } : {}),
  });

  // Bind HTTP port before starting collectors so a duplicate instance exits cleanly
  const bound = await server.listen(portOverride);
  collectors.start();
  agents.start();
  sleepInhibitor.tick();

  const wdTimer = setInterval(() => {
    watchdog.tick();
    alertChecker.tick();
    sleepInhibitor.tick();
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
    const cur = state.config;
    try {
      const fresh = await ledger.syncPayouts({
        pool,
        price,
        coin: cur.coin,
        wallet: cur.wallet,
        currency: cur.currency,
        http: httpGet,
      });
      for (const p of fresh) {
        state.log(`payout received: ${p.amount.toFixed(4)} ${cur.coin.toUpperCase()}`);
        notify(
          "Payout received",
          `${p.amount.toFixed(4)} ${cur.coin.toUpperCase()}${p.value != null ? ` = ${formatFiat(p.value, cur.currency, 2)}` : ""}`,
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
    if (hbTimer) clearInterval(hbTimer);
    sleepInhibitor.stop();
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
  minerdeck install-service [--agent] [--port <n>] [--data-dir <dir>] [--dry-run]
  minerdeck uninstall-service [--agent] [--dry-run]
  minerdeck schema`);
    return;
  }

  if (args[0] === "schema") {
    console.log(JSON.stringify(configJsonSchema(), null, 2));
    return;
  }

  if (args[0] === "install-service") {
    const res = await installService({
      mode: args.includes("--agent") ? "agent" : "dashboard",
      ...(port ? { port } : {}),
      ...(dataDir ? { dataDir } : {}),
      dryRun: args.includes("--dry-run"),
    });
    console.log(`${res.detail}\n\n${res.preview}`);
    return;
  }

  if (args[0] === "uninstall-service") {
    const res = await uninstallService({
      mode: args.includes("--agent") ? "agent" : "dashboard",
      dryRun: args.includes("--dry-run"),
    });
    console.log(`${res.detail}\n${res.preview}`);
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
