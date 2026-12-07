import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { HttpGet, Quote } from "@minerdeck/core";
import {
  bzminer,
  createAmdSmi,
  createCoinGecko,
  createCoinbase,
  createNtfy,
  createNvidiaSmi,
  createTelegram,
  createWebhook,
  krig,
  kryptex,
  lolminer,
  parseBzminerLog,
  parseHashrate,
  rigel,
  twominers,
  type WsLike,
} from "../src/index.js";

const fx = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
const json = (name: string) => JSON.parse(fx(name)) as unknown;
const WALLET = "prl1EXAMPLEWALLETxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const TH = 1e12;

/** Fake HttpGet: route URL substrings to fixtures; unknown URLs fail loudly. */
function routes(map: Record<string, string>): HttpGet {
  return async (url) => {
    const hit = Object.entries(map).find(([k]) => url.includes(k));
    if (!hit) throw new Error(`unexpected URL in test: ${url}`);
    return json(hit[1]);
  };
}

describe("krig", () => {
  it("reads the real KRig API response", async () => {
    const s = await krig.read({ http: async () => json("krig-api.json"), apiPort: 12000 });
    expect(s?.miner).toBe("krig");
    expect(s?.version).toBe("1.8.2");
    expect(s!.hashrate).toBeGreaterThan(100 * TH);
    expect(s!.hashrate).toBeLessThan(140 * TH);
    expect(s?.devices?.[0]?.name).toMatch(/RTX 5070/);
    expect(s?.rejected).toBe(0);
  });

  it("returns null when the miner isn't running", async () => {
    const s = await krig.read({
      http: async () => {
        throw new Error("ECONNREFUSED");
      },
      apiPort: 12000,
    });
    expect(s).toBeNull();
  });

  it("builds the tuned launch command and turns telemetry off", () => {
    const spec = krig.launch({
      // Native separators: launch() sets cwd with the host OS's path.dirname.
      exePath: path.join("Mining", "krig-miner-1.8.2", "krig-miner.exe"),
      pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
      wallet: WALLET,
      worker: "rtx5070-krig",
      coin: "pearl",
      apiPort: 12000,
      clocks: { coreLockMHz: 2692, coreOffsetMHz: 300, memLockMHz: 405 },
    });
    expect(spec.args).toEqual(
      expect.arrayContaining([
        "--no-telemetry",
        "--gpu-cclock",
        "2692",
        "--gpu-coffset",
        "300",
        "--gpu-mclock",
        "405",
      ]),
    );
    expect(spec.args).toContain(`${WALLET}/rtx5070-krig`);
    expect(spec.cwd).toMatch(/krig-miner-1\.8\.2$/);
  });

  it("charges no dev fee on Kryptex and 3% elsewhere", () => {
    expect(krig.devFee({ adapter: "kryptex", url: "" })).toBe(0);
    expect(krig.devFee({ adapter: "herominers", url: "" })).toBe(0.03);
  });

  it("emits explicit 0 clock offsets to clear previous profile offsets", () => {
    const spec = krig.launch({
      exePath: "C:\\Mining\\krig-miner.exe",
      pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
      wallet: WALLET,
      worker: "rtx5070-krig",
      coin: "pearl",
      apiPort: 12000,
      clocks: { coreOffsetMHz: 0, memOffsetMHz: 0 },
    });
    expect(spec.args).toEqual(expect.arrayContaining(["--gpu-coffset", "0", "--gpu-moffset", "0"]));
  });
});

describe("bzminer", () => {
  it("parses the real log: hashrate, shares and its sensor table", () => {
    const s = parseBzminerLog(fx("bzminer-tail.log"));
    expect(s?.hashrate).toBeCloseTo(121.01 * TH, -6);
    expect(s?.accepted).toBe(117);
    expect(s?.rejected).toBe(0);
    expect(s?.gpus[0]).toMatchObject({ index: 0, name: "GeForce RTX 5070", watts: 179.5, tempC: 62 });
  });

  it("reads through the tail reader and handles a stale log", async () => {
    const live = await bzminer.read({
      http: async () => null,
      apiPort: 0,
      logPath: "x.log",
      readTail: async () => fx("bzminer-tail.log"),
    });
    expect(live?.miner).toBe("bzminer");
    const stale = await bzminer.read({
      http: async () => null,
      apiPort: 0,
      logPath: "x.log",
      readTail: async () => null,
    });
    expect(stale).toBeNull();
  });

  it("refuses coins it has no algorithm for", () => {
    expect(() =>
      bzminer.launch({
        exePath: "/opt/bz/bzminer",
        pool: { adapter: "x", url: "stratum+tcp://x:1" },
        wallet: WALLET,
        worker: "w",
        coin: "dogecoin",
        apiPort: 0,
      }),
    ).toThrow(/algorithm/);
  });

  it("preserves multiple GPUs on different PCI buses and matches >bus:dev share rows", () => {
    const log = [
      "2026-11-30 04:53:37 INFO: pearl hashrate 240.0th  shares=50",
      "| >1:0 | GeForce RTX 5070 | 1 | 2 | 3 | 4 | 5 | 170.0w | 61C core |",
      "|  2:0 | GeForce RTX 4070 | 1 | 2 | 3 | 4 | 5 | 130.0w | 58C core |",
      "| >1:0 | i0 | 1m09s | 49/1/0 |",
    ].join("\n");
    const s = parseBzminerLog(log);
    expect(s?.gpus).toHaveLength(2);
    expect(s?.gpus[0]).toMatchObject({ index: 0, name: "GeForce RTX 5070", watts: 170 });
    expect(s?.gpus[1]).toMatchObject({ index: 1, name: "GeForce RTX 4070", watts: 130 });
    expect(s?.accepted).toBe(49);
    expect(s?.rejected).toBe(1);
  });
});

describe("parseHashrate", () => {
  it("handles miner-style units", () => {
    expect(parseHashrate("121.01", "th")).toBeCloseTo(121.01e12);
    expect(parseHashrate("83.77", "gh")).toBeCloseTo(83.77e9);
    expect(parseHashrate("5", "MH/s")).toBe(5e6);
    expect(() => parseHashrate("1", "zh")).toThrow();
  });
});

describe("kryptex", () => {
  const http = routes({
    "/pool/info": "kryptex-pool-info.json",
    "/miner/balance/": "kryptex-balance.json",
    [`/payouts/${WALLET}/stats`]: "kryptex-payout-stats.json",
    "/api/v3/miner/workers/": "kryptex-workers.json",
    "/api/v1/miner/payouts/": "kryptex-payouts.json",
  });

  it("reads network stats including the block reward", async () => {
    const n = await kryptex.network("pearl", http);
    expect(n.hashrate).toBeGreaterThan(1e19);
    expect(n.blockTimeSec).toBe(194);
    expect(n.blockReward).toBeGreaterThan(2000);
    expect(n.poolFee).toBe(0.03);
  });

  it("reads balance, threshold and payout stats", async () => {
    const a = await kryptex.account("pearl", WALLET, http);
    expect(a.payoutThreshold).toBe(1);
    expect(a.maturationSec).toBe(19400); // 100 blocks before pending rewards confirm
    expect(a.payoutRun).toEqual({ everyMinutes: 60, atMinute: 9 });
    expect(a.totalPaid).toBeGreaterThan(0);
  });

  it("reads workers with hashrates in H/s", async () => {
    const w = await kryptex.workers("pearl", WALLET, http);
    const krigWorker = w.find((x) => x.name === "rtx5070-krig");
    expect(krigWorker?.online).toBe(true);
    expect(krigWorker!.hashrate30m).toBeGreaterThan(50 * TH);
    expect(krigWorker?.lastShareAt).toBeInstanceOf(Date);
  });

  it("reads payouts with amounts and dates", async () => {
    const p = await kryptex.payouts("pearl", WALLET, http);
    expect(p).toHaveLength(3);
    expect(p[0]!.amount).toBeGreaterThan(0.9);
    expect(p[0]!.at.getUTCFullYear()).toBe(2026);
    expect(p[0]!.txid).toMatch(/^[0-9a-f]{64}$/);
  });

  it("stops early when stopAtId matches an already-seen payout", async () => {
    const all = await kryptex.payouts("pearl", WALLET, http);
    const secondId = all[1]!.id;
    const partial = await kryptex.payouts("pearl", WALLET, http, { stopAtId: (id) => id === secondId });
    expect(partial).toHaveLength(1);
    expect(partial[0]!.id).toBe(all[0]!.id);
  });

  it("refuses coins it doesn't map", async () => {
    await expect(kryptex.network("dogecoin", http)).rejects.toThrow(/doesn't map/);
  });
});

describe("coinbase", () => {
  const http = routes({
    "/ticker": "coinbase-ticker.json",
    "/stats": "coinbase-stats.json",
    "/candles": "coinbase-candles.json",
  });
  const cb = createCoinbase();

  it("maps Pearl to PEARL-USD", () => {
    expect(cb.symbol("pearl", "USD")).toBe("PEARL-USD");
  });

  it("reads spot price with 24 h change", async () => {
    const q = await cb.spot("PEARL-USD", http);
    expect(q.price).toBeGreaterThan(0.5);
    expect(q.change24h).not.toBeNull();
  });

  it("values a payout at the hourly close", async () => {
    const p = await cb.closeAt("PEARL-USD", new Date("2026-11-28T16:09:17Z"), http);
    expect(p).toBeGreaterThan(1);
  });

  it("streams ticker messages over WebSocket and reports heartbeats", () => {
    const handlers: Record<string, (ev: { data?: unknown }) => void> = {};
    const sent: string[] = [];
    const fake: WsLike = {
      send: (d) => sent.push(d),
      close: vi.fn(),
      addEventListener: (t, fn) => (handlers[t] = fn),
    };
    const quotes: Quote[] = [];
    const alive = vi.fn();
    const s = createCoinbase(() => fake).stream!("PEARL-USD", (q) => quotes.push(q), alive, vi.fn());
    handlers.open!({});
    expect(JSON.parse(sent[0]!)).toMatchObject({ type: "subscribe", product_ids: ["PEARL-USD"] });
    handlers.message!({ data: JSON.stringify({ type: "heartbeat", product_id: "PEARL-USD" }) });
    handlers.message!({
      data: JSON.stringify({
        type: "ticker",
        product_id: "PEARL-USD",
        price: "1.7064",
        open_24h: "1.7439",
        best_bid: "1.6977",
      }),
    });
    expect(alive).toHaveBeenCalledTimes(2);
    expect(quotes[0]?.price).toBe(1.7064);
    expect(quotes[0]?.change24h).toBeCloseTo(1.7064 / 1.7439 - 1, 6);
    s.close();
    expect(fake.close).toHaveBeenCalled();
  });
});

describe("nvidia-smi", () => {
  it("parses the real CSV output", async () => {
    const g = await createNvidiaSmi(async () => fx("nvidia-smi.csv")).read();
    expect(g[0]).toMatchObject({ index: 0, name: "NVIDIA GeForce RTX 5070", vendor: "nvidia" });
    expect(g[0]!.watts).toBeGreaterThan(100);
  });

  it("returns no GPUs when nvidia-smi is missing", async () => {
    const g = await createNvidiaSmi(async () => {
      throw new Error("ENOENT");
    }).read();
    expect(g).toEqual([]);
  });

  it("handles N/A fields on laptop GPUs", async () => {
    const g = await createNvidiaSmi(
      async () => "0, [N/A], 65, 2520, 8101, 100, NVIDIA GeForce RTX 4060 Laptop GPU",
    ).read();
    expect(g[0]?.watts).toBeNull();
    expect(g[0]?.tempC).toBe(65);
  });
});

describe("ntfy", () => {
  it("publishes JSON so titles can hold any characters", async () => {
    const post = vi.fn(async () => {});
    await createNtfy({ server: "https://ntfy.sh/", topic: "minerdeck-abcdefghijklmnop", post }).send({
      title: "Payout received — 1.02 PEARL",
      message: "≈ $1.73",
      priority: 3,
    });
    const [url, body] = post.mock.calls[0] as unknown as [string, string];
    expect(url).toBe("https://ntfy.sh/");
    expect(JSON.parse(body)).toMatchObject({
      topic: "minerdeck-abcdefghijklmnop",
      title: "Payout received — 1.02 PEARL",
    });
  });

  it("rejects short, guessable topics", () => {
    expect(() => createNtfy({ server: "https://ntfy.sh", topic: "mining", post: async () => {} })).toThrow(
      /random/,
    );
  });
});

describe("new adapters (lolminer, rigel, twominers, coingecko, amd-smi, webhook, telegram)", () => {
  it("parses nvidia-smi 8-column CSV with fan speed", async () => {
    const g = await createNvidiaSmi(
      async () => "0, 145.5, 61, 2500, 7001, 100, 54, NVIDIA GeForce RTX 5070",
    ).read();
    expect(g[0]).toMatchObject({
      index: 0,
      watts: 145.5,
      tempC: 61,
      fanPct: 54,
      name: "NVIDIA GeForce RTX 5070",
    });
  });

  it("parses rocm-smi JSON output for AMD GPUs", async () => {
    const sample = JSON.stringify({
      card0: {
        "Card series": "Radeon RX 7900 XTX",
        "Average Graphics Package Power (W)": "240.5",
        "Temperature (Sensor edge) (C)": "64.0",
        "Temperature (Sensor memory) (C)": "78.0",
        "Fan speed (%)": "55",
        "GPU use (%)": "99",
      },
    });
    const g = await createAmdSmi(async () => sample).read();
    expect(g[0]).toMatchObject({
      index: 0,
      name: "Radeon RX 7900 XTX",
      watts: 240.5,
      tempC: 64,
      memTempC: 78,
      fanPct: 55,
      vendor: "amd",
    });
  });

  it("reads lolMiner stats and builds launch args", async () => {
    const spec = lolminer.launch({
      exePath: "/opt/lolMiner",
      pool: { adapter: "twominers", url: "etc.2miners.com:1010" },
      wallet: "0xabc",
      worker: "rig1",
      coin: "ethereum-classic",
      apiPort: 12001,
      clocks: { coreLockMHz: 1500, powerLimitW: 160 },
    });
    expect(spec.args).toEqual(expect.arrayContaining(["--algo", "ETCHASH", "--cclk", "1500", "--pl", "160"]));
    const stats = await lolminer.read({
      apiPort: 12001,
      http: async () => ({
        Software: "lolMiner 1.88",
        Algorithms: [
          {
            Total_Performance: 62.5,
            Performance_Factor: 1e6,
            Total_Accepted: 42,
            Total_Rejected: 1,
            Total_Stales: 0,
            Worker_Performance: [62.5],
          },
        ],
        Workers: [{ Index: 0, Name: "RTX 3070", Power: 125, Core_Temp: 54, Mem_Temp: 68, Fan_Speed: 45 }],
      }),
    });
    expect(stats).toMatchObject({ miner: "lolminer", version: "1.88", hashrate: 62.5e6, accepted: 42 });
    expect(stats?.gpus?.[0]).toMatchObject({ tempC: 54, memTempC: 68, fanPct: 45 });
  });

  it("reads Rigel stats and builds launch args", async () => {
    const spec = rigel.launch({
      exePath: "/opt/rigel",
      pool: { adapter: "twominers", url: "rvn.2miners.com:6060" },
      wallet: "R123",
      worker: "rig1",
      coin: "ravencoin",
      apiPort: 12002,
      clocks: { coreLockMHz: 1800, memOffsetMHz: 500 },
    });
    expect(spec.args).toEqual(
      expect.arrayContaining(["-a", "kawpow", "--lock-cclock", "1800", "--mclock", "500"]),
    );
    const stats = await rigel.read({
      apiPort: 12002,
      http: async () => ({
        version: "1.18.2",
        hashrate: { kawpow: 34.2e6 },
        solution_stat: { kawpow: { accepted: 19, rejected: 0 } },
        devices: [
          {
            id: 0,
            name: "RTX 4070",
            power_usage: 140,
            temperature: { core: 59, memory: 72 },
            fan_speed: 50,
            clocks: { core: 1800, memory: 10500 },
            hashrate: { kawpow: 34.2e6 },
          },
        ],
      }),
    });
    expect(stats).toMatchObject({ miner: "rigel", version: "1.18.2", hashrate: 34.2e6, accepted: 19 });
    expect(stats?.gpus?.[0]).toMatchObject({ watts: 140, tempC: 59, memTempC: 72, fanPct: 50 });
  });

  it("reads 2Miners network, account, workers and payouts", async () => {
    const fakeHttp: HttpGet = async (url) => {
      if (url.includes("/api/stats")) {
        return { nodes: [{ difficulty: "2500000000000000", height: "20000000", avgBlockTime: "13.1" }] };
      }
      return {
        stats: { balance: 500_000_000, immature: 100_000_000, paid: 2_000_000_000 },
        config: { minPayout: 1_000_000_000 },
        workers: { rig1: { hr: 60e6, hr2: 59e6, lastBeat: 1_700_000_000, offline: false } },
        payments: [{ amount: 1_000_000_000, timestamp: 1_700_000_000, tx: "0xtx1", txFee: 1_000_000 }],
      };
    };
    const net = await twominers.network("ethereum-classic", fakeHttp);
    expect(net.hashrate).toBeGreaterThan(1e14);
    const acc = await twominers.account("ethereum-classic", "0xabc", fakeHttp);
    expect(acc.confirmed).toBeCloseTo(0.5);
    expect(acc.payoutThreshold).toBeCloseTo(1);
    const workers = await twominers.workers("ethereum-classic", "0xabc", fakeHttp);
    expect(workers[0]).toMatchObject({ name: "rig1", online: true, hashrate30m: 60e6 });
    const pays = await twominers.payouts("ethereum-classic", "0xabc", fakeHttp);
    expect(pays[0]).toMatchObject({ id: "0xtx1", amount: 1 });
  });

  it("reads CoinGecko spot & historical closeAt prices", async () => {
    const cg = createCoinGecko();
    expect(cg.symbol("ravencoin", "USD")).toBe("ravencoin:usd");
    const spot = await cg.spot("ravencoin:usd", async () => ({
      ravencoin: { usd: 0.025, usd_24h_change: -4.2 },
    }));
    expect(spot.price).toBe(0.025);
    expect(spot.change24h).toBeCloseTo(-0.042);
    const at = new Date("2026-11-28T16:00:00Z");
    const px = await cg.closeAt("ravencoin:usd", at, async () => ({
      prices: [
        [at.getTime() - 3600_000, 0.024],
        [at.getTime(), 0.026],
      ],
    }));
    expect(px).toBe(0.026);
  });

  it("formats Discord, Slack, generic webhooks, and Telegram notifications", async () => {
    const post = vi.fn<(...args: [string, string, Record<string, string>]) => Promise<void>>(async () => {});
    await createWebhook({ url: "https://discord.com/api/webhooks/1/a", format: "discord", post }).send({
      title: "High Temp",
      message: "85C",
      priority: 5,
    });
    expect(JSON.parse(post.mock.calls[0]![1])).toMatchObject({ embeds: [{ title: "High Temp" }] });

    await createWebhook({ url: "https://hooks.slack.com/services/1/2/3", format: "slack", post }).send({
      title: "Payout",
      message: "1 PRL",
      priority: 3,
    });
    expect(JSON.parse(post.mock.calls[1]![1])).toMatchObject({ text: "*Payout*\n1 PRL" });

    await createTelegram({ botToken: "123456:ABCdefGHIjklMNOpqrSTUvwxyz", chatId: "999", post }).send({
      title: "Alert",
      message: "Hello",
      priority: 4,
    });
    expect(post.mock.calls[2]![0]).toBe(
      "https://api.telegram.org/bot123456:ABCdefGHIjklMNOpqrSTUvwxyz/sendMessage",
    );
  });
});
