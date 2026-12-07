/**
 * lolMiner adapter. Reads live stats from its built-in HTTP JSON API (`--apiport`).
 * Supports core/mem clock locks, offsets, and power limits across NVIDIA & AMD GPUs.
 */
import path from "node:path";
import { z } from "zod";
import type { GpuReading, MinerAdapter, MinerProfileInput } from "@minerdeck/core";
import { expectShape } from "../util.js";

const ALGOS: Record<string, string> = {
  "ethereum-classic": "ETCHASH",
  ergo: "AUTOLYKOS2",
  kaspa: "KASPA",
  alephium: "ALEPH",
  nexa: "NEXA",
  conflux: "OCTOPUS",
};

const ApiSchema = z.object({
  Software: z.string().optional(),
  Algorithms: z
    .array(
      z.object({
        Algorithm: z.string().optional(),
        Total_Performance: z.number(),
        Performance_Factor: z.number().optional(),
        Total_Accepted: z.number(),
        Total_Rejected: z.number(),
        Total_Stales: z.number().optional(),
        Worker_Performance: z.array(z.number()).optional(),
      }),
    )
    .optional(),
  Workers: z
    .array(
      z.object({
        Index: z.number(),
        Name: z.string().optional(),
        Power: z.number().nullable().optional(),
        Core_Temp: z.number().nullable().optional(),
        Mem_Temp: z.number().nullable().optional(),
        Fan_Speed: z.number().nullable().optional(),
        CCLK: z.number().nullable().optional(),
        MCLK: z.number().nullable().optional(),
      }),
    )
    .optional(),
});

export const lolminer: MinerAdapter = {
  id: "lolminer",
  displayName: "lolMiner",
  processNames: ["lolMiner.exe", "lolMiner"],
  capabilities: { coreLock: true, coreOffset: true, memLock: true, memOffset: true, powerLimit: true },
  stop: "ctrl-c",
  devFee: () => 0.01,

  launch(p: MinerProfileInput) {
    const algo = ALGOS[p.coin];
    if (!algo) throw new Error(`lolMiner adapter doesn't know the algorithm for "${p.coin}" yet`);
    const args = [
      "--algo",
      algo,
      "--pool",
      p.pool.url,
      "--user",
      `${p.wallet}.${p.worker}`,
      "--apiport",
      String(p.apiPort),
      "--apihost",
      "127.0.0.1",
    ];
    const c = p.clocks ?? {};
    if (c.coreLockMHz) args.push("--cclk", String(c.coreLockMHz));
    if (c.coreOffsetMHz !== undefined) args.push("--coff", String(c.coreOffsetMHz));
    if (c.memLockMHz) args.push("--mclk", String(c.memLockMHz));
    if (c.memOffsetMHz !== undefined) args.push("--moff", String(c.memOffsetMHz));
    if (c.powerLimitW) args.push("--pl", String(c.powerLimitW));
    args.push(...(p.extraArgs ?? []));
    return { exe: p.exePath, args, cwd: path.dirname(p.exePath) };
  },

  async read(ctx) {
    let raw: unknown;
    try {
      raw = await ctx.http(`http://127.0.0.1:${ctx.apiPort}/`, { timeoutMs: 3000 });
    } catch {
      return null;
    }
    const d = expectShape(ApiSchema, raw, "lolMiner API");
    const algo = d.Algorithms?.[0];
    if (!algo) return null;
    const factor = algo.Performance_Factor ?? 1e6;
    const hashrate = algo.Total_Performance * factor;
    const workers = d.Workers ?? [];
    const devices = workers.map((w, i) => ({
      index: w.Index,
      ...(w.Name ? { name: w.Name } : {}),
      hashrate: (algo.Worker_Performance?.[i] ?? 0) * factor,
    }));
    const gpus: GpuReading[] = workers.map((w) => ({
      index: w.Index,
      name: w.Name ?? `GPU ${w.Index}`,
      watts: w.Power ?? null,
      tempC: w.Core_Temp ?? null,
      memTempC: w.Mem_Temp ?? null,
      fanPct: w.Fan_Speed ?? null,
      coreMHz: w.CCLK ?? null,
      memMHz: w.MCLK ?? null,
      vendor: "unknown",
    }));
    const version = d.Software?.replace(/^lolMiner\s*/i, "");
    return {
      miner: "lolminer",
      ...(version ? { version } : {}),
      hashrate,
      accepted: algo.Total_Accepted,
      rejected: algo.Total_Rejected,
      stale: algo.Total_Stales ?? 0,
      ...(devices.length ? { devices } : {}),
      ...(gpus.length ? { gpus } : {}),
    };
  },
};
