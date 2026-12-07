import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { krig } from "@minerdeck/adapters";
import { cmdMetricsToken } from "../src/metrics-token.js";
import { Ledger } from "../src/ledger.js";
import { Exposition, renderMetrics } from "../src/metrics.js";
import { ProcessManager, type ProcessOps } from "../src/process.js";
import { DashboardServer } from "../src/server.js";
import { State } from "../src/state.js";
import { Store, type Secrets } from "../src/store.js";
import { VERSION } from "../src/version.js";
import { PEARL_NET, TH, testConfig } from "./helpers.js";

const NOW = new Date("2026-12-04T12:00:00Z");
const FP = Array.from({ length: 32 }, () => "AB").join(":");

function fullState(over: { tempUnit?: "C" | "F"; currency?: string } = {}) {
  const cfg = testConfig({
    agents: [
      { name: "laptop", url: "https://100.80.1.9:8421", certFingerprint: FP },
      { name: "old-rig", url: "https://10.0.0.9:8421", certFingerprint: FP },
    ],
  });
  if (over.tempUnit) cfg.tempUnit = over.tempUnit;
  if (over.currency) cfg.currency = over.currency;
  const s = new State(cfg);
  s.local.activeProfile = "tuned";
  s.local.miner = { miner: "krig", hashrate: 120 * TH, accepted: 100, rejected: 2, stale: 1 };
  s.local.gpus = [
    { index: 0, name: 'RTX "5070"\\ x', watts: 215, tempC: 67, coreMHz: 2857, memMHz: 14001, utilPct: 100 },
  ];
  s.agents.set("laptop", {
    name: "laptop",
    worker: "laptop",
    miner: { miner: "krig", hashrate: 60 * TH, accepted: 40, rejected: 0, stale: 0 },
    devFee: 0,
    gpus: [{ index: 0, name: "RTX 4060 Laptop", watts: 86, tempC: 71.2 }],
    profiles: { default: "KRig" },
    activeProfile: "default",
    busy: null,
    seenAt: NOW.getTime() - 5_000,
  });
  // old-rig last reported an hour ago: up 0, no GPU or share series.
  s.agents.set("old-rig", {
    name: "old-rig",
    worker: "old-rig",
    miner: { miner: "krig", hashrate: 50 * TH, accepted: 9, rejected: 0, stale: 0 },
    devFee: 0,
    gpus: [{ index: 0, name: "RTX 3080", watts: 220, tempC: 60 }],
    profiles: {},
    activeProfile: null,
    busy: null,
    seenAt: NOW.getTime() - 3_600_000,
  });
  s.pool.network = { ...PEARL_NET, height: 150_549 };
  s.pool.account = { coin: "pearl", confirmed: 0.91, unconfirmed: 0.23, payoutThreshold: 1, totalPaid: 12.5 };
  s.pool.updatedAt = NOW.getTime();
  s.pool.workers = [
    {
      name: "garage-rig",
      online: true,
      hashrate30m: 80 * TH,
      hashrate3h: 80 * TH,
      hashrate24h: 80 * TH,
      valid: 1,
      stale: 0,
      invalid: 0,
      lastShareAt: NOW,
    },
  ];
  s.price.quote = { symbol: "PEARL-USD", price: 1.54, change24h: -0.021, at: NOW, source: "coinbase" };
  s.alerts = ["laptop: GPU at 85°C (alert at 80°C)"];
  return s;
}

/** Parse exposition text into { header lines, samples } and check the 0.0.4 grammar on the way. */
function parse(text: string) {
  expect(text.endsWith("\n")).toBe(true);
  const samples = new Map<string, number>();
  const families: string[] = [];
  let current = "";
  for (const line of text.trimEnd().split("\n")) {
    if (line.startsWith("# HELP ")) {
      current = line.split(" ")[2]!;
      expect(families).not.toContain(current); // one header per family
      families.push(current);
      continue;
    }
    if (line.startsWith("# TYPE ")) {
      expect(line.split(" ")[2]).toBe(current);
      expect(["gauge", "counter"]).toContain(line.split(" ")[3]);
      continue;
    }
    const m = /^([a-z_:][a-z0-9_:]*)(\{.*\})? (-?[0-9.e+-]+)$/i.exec(line);
    expect(m, `bad sample line: ${line}`).not.toBeNull();
    expect(m![1]).toBe(current); // samples sit under their own family header
    const key = `${m![1]}${m![2] ?? ""}`;
    expect(samples.has(key), `duplicate series ${key}`).toBe(false);
    samples.set(key, Number(m![3]));
  }
  return { samples, families };
}

describe("Prometheus exposition", () => {
  it("escapes label values and HELP text, and omits unknown values", () => {
    const e = new Exposition();
    e.add("x_info", "gauge", "Back\\slash\nhelp", { name: 'a"b\\c\nd\re' }, 1);
    e.add("x_value", "gauge", "Value.", {}, null);
    e.add("x_value", "gauge", "Value.", { k: "nan" }, Number.NaN);
    e.add("x_value", "gauge", "Value.", { k: "inf" }, Number.POSITIVE_INFINITY);
    e.add("x_zero", "gauge", "Zero.", {}, -0);
    expect(e.text()).toBe(
      [
        "# HELP x_info Back\\\\slash\\nhelp",
        "# TYPE x_info gauge",
        'x_info{name="a\\"b\\\\c\\nd\\ne"} 1',
        "# HELP x_zero Zero.",
        "# TYPE x_zero gauge",
        "x_zero 0",
        "",
      ].join("\n"),
    );
  });

  it("renders a full snapshot as valid exposition text", () => {
    const { samples, families } = parse(renderMetrics(fullState(), NOW));
    expect(samples.get(`minerdeck_build_info{version="${VERSION}",node_version="${process.version}"}`)).toBe(
      1,
    );
    expect(samples.get('minerdeck_machine_up{machine="desktop",source="local"}')).toBe(1);
    expect(samples.get('minerdeck_machine_up{machine="laptop",source="agent"}')).toBe(1);
    expect(samples.get('minerdeck_machine_up{machine="old-rig",source="agent"}')).toBe(0);
    expect(samples.get('minerdeck_machine_up{machine="garage-rig",source="pool"}')).toBe(1);
    expect(
      samples.get(
        'minerdeck_machine_hashrate_hashes_per_second{machine="laptop",source="agent",coin="pearl"}',
      ),
    ).toBe(60e12);
    expect(samples.get('minerdeck_machine_temperature_celsius{machine="laptop",source="agent"}')).toBe(71.2);
    expect(
      samples.get(
        'minerdeck_gpu_core_clock_hertz{machine="desktop",source="local",index="0",name="RTX \\"5070\\"\\\\ x"}',
      ),
    ).toBe(2857e6);
    expect(
      samples.get(
        'minerdeck_gpu_utilization_ratio{machine="desktop",source="local",index="0",name="RTX \\"5070\\"\\\\ x"}',
      ),
    ).toBe(1);
    expect(
      samples.get('minerdeck_miner_shares_total{machine="desktop",source="local",status="rejected"}'),
    ).toBe(2);
    expect(
      samples.get('minerdeck_miner_shares_total{machine="laptop",source="agent",status="accepted"}'),
    ).toBe(40);
    expect(samples.get('minerdeck_pool_network_block_height{coin="pearl"}')).toBe(150_549);
    expect(samples.get('minerdeck_pool_balance_pending_coins{coin="pearl"}')).toBe(0.23);
    expect(samples.get('minerdeck_coin_price_change_24h_ratio{coin="pearl",currency="USD"}')).toBe(-0.021);
    expect(samples.get("minerdeck_alerts_active")).toBe(1);
    expect(samples.get("minerdeck_daemon_user_stopped")).toBe(0);
    expect(text(fullState())).toContain("# TYPE minerdeck_miner_shares_total counter");

    // Stale agent: no GPU or share series. Pool-only worker: no power/temp/money-from-power.
    const keys = [...samples.keys()];
    expect(keys.some((k) => k.includes('machine="old-rig"') && !k.startsWith("minerdeck_machine_up"))).toBe(
      false,
    );
    expect(
      keys.some((k) => k.includes('machine="garage-rig"') && /power|temperature|profit|break_even/.test(k)),
    ).toBe(false);
    // Never a wallet, never free text.
    expect(text(fullState())).not.toContain("prl1EXAMPLE");
    expect(text(fullState())).not.toContain("GPU at 85");
    expect(families.length).toBeGreaterThan(30);
  });

  it("keeps temperatures in °C in °F mode, and labels money with the configured currency", () => {
    const { samples } = parse(renderMetrics(fullState({ tempUnit: "F", currency: "eur" }), NOW));
    expect(samples.get('minerdeck_machine_temperature_celsius{machine="desktop",source="local"}')).toBe(67);
    expect(samples.get('minerdeck_electricity_price_per_kwh{currency="EUR"}')).toBe(0.176);
    expect([...samples.keys()].some((k) => k.includes('currency="USD"'))).toBe(false);
  });

  it("reports a stopped miner and a pool outage without inventing zeros", () => {
    const s = fullState();
    s.local.miner = null;
    s.userStopped = true;
    s.pool.network = null;
    s.pool.account = null;
    s.pool.error = "timeout";
    s.price.quote = null;
    const { samples } = parse(renderMetrics(s, NOW));
    expect(samples.get('minerdeck_machine_up{machine="desktop",source="local"}')).toBe(0);
    expect(samples.get('minerdeck_pool_scrape_ok{coin="pearl"}')).toBe(0);
    expect(samples.get("minerdeck_daemon_user_stopped")).toBe(1);
    const keys = [...samples.keys()];
    expect(keys.some((k) => k.startsWith('minerdeck_miner_shares_total{machine="desktop"'))).toBe(false);
    expect(
      keys.some((k) =>
        /coins_per_day|revenue|profit|break_even|power_cost|heat_credit|coin_price\b|pool_network|balance/.test(
          k,
        ),
      ),
    ).toBe(false);
    expect(samples.get('minerdeck_coin_price_live{coin="pearl",currency="USD"}')).toBe(0);
  });

  it("without a price, keeps coins and costs (when all machines report power) and never reports profit", () => {
    const s = fullState();
    s.pool.workers = []; // all active machines report power
    s.price.quote = null;
    const { samples } = parse(renderMetrics(s, NOW));
    const keys = [...samples.keys()];
    expect(keys.some((k) => /revenue|profit|coin_price\b|change_24h|price_timestamp/.test(k))).toBe(false);
    expect(
      samples.get('minerdeck_machine_coins_per_day{machine="desktop",source="local",coin="pearl"}'),
    ).toBeGreaterThan(0);
    expect(
      samples.get('minerdeck_machine_power_cost_per_day{machine="desktop",source="local",currency="USD"}'),
    ).toBeGreaterThan(0);
    expect(
      samples.get(
        'minerdeck_machine_break_even_price{machine="desktop",source="local",coin="pearl",currency="USD"}',
      ),
    ).toBeGreaterThan(0);
    expect(samples.get('minerdeck_total_power_cost_per_day{currency="USD"}')).toBeGreaterThan(0);
    expect(samples.get('minerdeck_coin_price_live{coin="pearl",currency="USD"}')).toBe(0);
  });

  it("omits stale cached pool/price metrics when the latest poll failed", () => {
    const s = fullState();
    // Simulate a failed poll that leaves previously cached network/account/quote objects in State
    s.pool.error = "503 Service Unavailable";
    s.price.error = "Coinbase timeout";
    const { samples } = parse(renderMetrics(s, NOW));
    const keys = [...samples.keys()];
    expect(samples.get('minerdeck_pool_scrape_ok{coin="pearl"}')).toBe(0);
    expect(samples.get('minerdeck_coin_price_live{coin="pearl",currency="USD"}')).toBe(0);
    expect(
      keys.some((k) =>
        /pool_network|pool_balance|pool_payout|pool_total_paid|pool_estimated|pool_fee|coins_per_day|revenue|profit|break_even|coin_price\b|change_24h|price_timestamp|source="pool"/.test(
          k,
        ),
      ),
    ).toBe(false);
    // Local & fresh agent hardware metrics stay intact
    expect(samples.get('minerdeck_machine_up{machine="desktop",source="local"}')).toBe(1);
    expect(samples.get('minerdeck_machine_up{machine="laptop",source="agent"}')).toBe(1);
  });

  it("emits machine_up 0 for offline pool-only workers and omits incomplete fleet power costs", () => {
    const s = fullState();
    s.pool.workers.push({
      name: "shed-rig",
      online: false,
      hashrate30m: 0,
      hashrate3h: 0,
      hashrate24h: 0,
      valid: 10,
      stale: 0,
      invalid: 0,
      lastShareAt: new Date(NOW.getTime() - 3_600_000),
    });
    const { samples } = parse(renderMetrics(s, NOW));
    expect(samples.get('minerdeck_machine_up{machine="garage-rig",source="pool"}')).toBe(1);
    expect(samples.get('minerdeck_machine_up{machine="shed-rig",source="pool"}')).toBe(0);
    // garage-rig has unknown power -> fleet power-cost-derived metrics must be omitted (not undercounted)
    expect(samples.has('minerdeck_total_power_cost_per_day{currency="USD"}')).toBe(false);
    expect(samples.has('minerdeck_total_heat_credit_per_day{currency="USD"}')).toBe(false);
    expect(samples.has('minerdeck_total_break_even_price{coin="pearl",currency="USD"}')).toBe(false);
    expect(samples.has('minerdeck_total_profit_per_day{coin="pearl",currency="USD"}')).toBe(false);
    // Revenue and coins remain available since every machine has hashrate
    expect(samples.get('minerdeck_total_revenue_per_day{coin="pearl",currency="USD"}')).toBeGreaterThan(0);
  });

  it("omits total hashrate when no machines report and agrees on the exact 30 s agent freshness boundary", () => {
    const empty = fullState();
    empty.local.miner = null;
    empty.agents.clear();
    empty.pool.workers = [];
    const emptySamples = parse(renderMetrics(empty, NOW)).samples;
    expect(emptySamples.has('minerdeck_total_hashrate_hashes_per_second{coin="pearl"}')).toBe(false);

    const edge = fullState();
    edge.agents.get("laptop")!.seenAt = NOW.getTime() - 30_000; // exactly 30 s old
    const edgeSamples = parse(renderMetrics(edge, NOW)).samples;
    expect(edgeSamples.get('minerdeck_machine_up{machine="laptop",source="agent"}')).toBe(1);
    expect(
      edgeSamples.get(
        'minerdeck_machine_hashrate_hashes_per_second{machine="laptop",source="agent",coin="pearl"}',
      ),
    ).toBe(60e12);
  });

  it("stays a valid scrape when an agent has the same name as this PC", () => {
    const s = fullState();
    const laptop = s.agents.get("laptop")!;
    s.agents.set("desktop", {
      ...laptop,
      name: "desktop",
      gpus: [{ index: 0, name: s.local.gpus[0]!.name, watts: 200, tempC: 60 }],
    });
    s.agents.get("desktop")!.miner = { ...laptop.miner!, accepted: 1 };
    // Repeat a GPU index in one report too: must not produce a duplicate series either.
    s.local.gpus = [...s.local.gpus, { ...s.local.gpus[0]!, tempC: 99 }];
    const { samples } = parse(renderMetrics(s, NOW)); // parse() fails on any duplicate series
    expect(
      samples.get(
        'minerdeck_gpu_temperature_celsius{machine="desktop",source="local",index="0",name="RTX \\"5070\\"\\\\ x"}',
      ),
    ).toBe(67);
    expect(
      samples.get(
        'minerdeck_gpu_temperature_celsius{machine="desktop",source="agent",index="0",name="RTX \\"5070\\"\\\\ x"}',
      ),
    ).toBe(60);
  });

  it("metrics-token stores only a SHA-256, uses configured/override port, and serializes concurrent writes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minerdeck-token-"));
    const logged: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => logged.push(args.join(" ")));
    try {
      const store = new Store(dir);
      const cfg = testConfig();
      cfg.server.port = 9420;
      await store.saveConfig(cfg);

      // Concurrent secrets update + metrics-token must not drop either field
      const [t1] = await Promise.all([
        cmdMetricsToken(store),
        store.updateSecrets((s) => {
          s.agents = { ...s.agents, laptop: "agent-key-123" };
        }),
      ]);
      const sec1 = await store.loadSecrets();
      expect(sec1.metricsTokenHash).toBe(createHash("sha256").update(t1).digest("hex"));
      expect(sec1.agents?.laptop).toBe("agent-key-123");
      expect(readFileSync(path.join(dir, "secrets.json"), "utf8")).not.toContain(t1);
      expect(logged.join("\n")).toContain('"<this-pc>:9420"');

      logged.length = 0;
      const t2 = await cmdMetricsToken(store, 9999);
      expect(t2).not.toBe(t1);
      expect((await store.loadSecrets()).metricsTokenHash).toBe(
        createHash("sha256").update(t2).digest("hex"),
      );
      expect(logged.join("\n")).toContain('"<this-pc>:9999"');
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps VERSION in step with the daemon's package.json", () => {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8")) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });
});

function text(s: State) {
  return renderMetrics(s, NOW);
}

// ---------------------------------------------------------------- HTTP access
function request(
  host: string,
  port: number,
  opts: { method?: string; headers?: Record<string, string>; hostHeader?: string } = {},
) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const r = http.request(
        {
          hostname: host,
          port,
          path: "/metrics",
          method: opts.method ?? "GET",
          headers: { Host: opts.hostHeader ?? `${host}:${port}`, ...opts.headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      r.on("error", reject);
      r.end();
    },
  );
}

function server(state: State, secrets: () => Secrets) {
  const ledger = new Ledger(":memory:");
  const ops: ProcessOps = {
    launch: async () => 1,
    list: async () => [],
    interrupt: async () => true,
    forceKill: async () => {},
    resetClocks: async () => {},
  };
  const pm = new ProcessManager({ state, ops, miners: { krig }, sleep: async () => {} });
  const srv = new DashboardServer({ state, ledger, processManager: pm, getSecrets: secrets });
  return { srv, ledger };
}

const lanIp = Object.values(networkInterfaces())
  .flat()
  .find((e) => e && !e.internal && e.family === "IPv4")?.address;

describe("GET /metrics access", () => {
  it("serves localhost without a token, keeps the Host guard, and supports HEAD only besides GET", async () => {
    const { srv, ledger } = server(fullState(), () => ({}));
    const port = await srv.listen(0, "127.0.0.1");
    try {
      const ok = await request("127.0.0.1", port);
      expect(ok.status).toBe(200);
      expect(ok.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(ok.headers["cache-control"]).toBe("no-store");
      expect(ok.body).toContain("minerdeck_machine_up");

      expect((await request("127.0.0.1", port, { hostHeader: "evil.example" })).status).toBe(403);
      const head = await request("127.0.0.1", port, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.body).toBe("");
      const post = await request("127.0.0.1", port, { method: "POST" });
      expect(post.status).toBe(405);
      expect(post.headers.allow).toBe("GET, HEAD");
    } finally {
      await srv.close();
      ledger.close();
    }
  });

  it.skipIf(!lanIp)(
    "lets a remote Prometheus in only with the bearer token from `metrics-token`",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "minerdeck-metrics-"));
      const store = new Store(dir);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const state = fullState();
        state.agents.get("laptop")!.seenAt = Date.now(); // the server renders with the real clock
        state.config.server.remoteAccess.enabled = true;
        state.config.server.remoteAccess.allow = [`${lanIp}/32`];
        let secrets: Secrets = {
          passwordHash: "scrypt$16384$8$1$AAAAAAAAAAA=$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        };
        const { srv, ledger } = server(state, () => secrets);
        const port = await srv.listen(0, "0.0.0.0");
        try {
          const none = await request(lanIp!, port);
          expect(none.status).toBe(401);
          expect(none.headers["www-authenticate"]).toMatch(/^Bearer/);
          expect(none.body).toMatch(/metrics-token/);

          const token = await cmdMetricsToken(store);
          secrets = { ...secrets, ...(await store.loadSecrets()) };
          expect(secrets.metricsTokenHash).toMatch(/^[0-9a-f]{64}$/);
          expect(JSON.stringify(secrets)).not.toContain(token); // only the hash is stored

          expect((await request(lanIp!, port, { headers: { Authorization: "Bearer wrong" } })).status).toBe(
            401,
          );
          expect((await request(lanIp!, port, { headers: { Authorization: `Basic ${token}` } })).status).toBe(
            401,
          );
          const ok = await request(lanIp!, port, { headers: { Authorization: `Bearer ${token}` } });
          expect(ok.status).toBe(200);
          expect(ok.body).toContain('minerdeck_machine_up{machine="laptop",source="agent"} 1');

          // A valid token doesn't help a client outside remoteAccess.allow.
          state.config.server.remoteAccess.allow = ["192.0.2.0/24"];
          expect(
            (await request(lanIp!, port, { headers: { Authorization: `Bearer ${token}` } })).status,
          ).toBe(403);
          state.config.server.remoteAccess.allow = [`${lanIp}/32`];

          // Rotating the token locks the old one out.
          await cmdMetricsToken(store);
          secrets = { ...secrets, ...(await store.loadSecrets()) };
          expect(
            (await request(lanIp!, port, { headers: { Authorization: `Bearer ${token}` } })).status,
          ).toBe(401);
        } finally {
          await srv.close();
          ledger.close();
        }
      } finally {
        log.mockRestore();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
