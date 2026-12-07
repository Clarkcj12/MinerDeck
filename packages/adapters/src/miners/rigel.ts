/**
 * Rigel miner adapter (NVIDIA). Reads live stats from its HTTP JSON API (`--api-bind`).
 */
import path from "node:path";
import { z } from "zod";
import type { GpuReading, MinerAdapter, MinerProfileInput } from "@minerdeck/core";
import { expectShape } from "../util.js";

const ALGOS: Record<string, string> = {
  ergo: "autolykos2",
  kaspa: "kheavyhash",
  alephium: "alephium",
  nexa: "nexapow",
  conflux: "octopus",
  ravencoin: "kawpow",
  "ethereum-classic": "etchash",
};

const ApiSchema = z.object({
  version: z.string().optional(),
  algorithm: z.string().optional(),
  hashrate: z.record(z.string(), z.number().nullable()).optional(),
  solution_stat: z
    .record(
      z.string(),
      z.object({
        accepted: z.number(),
        rejected: z.number(),
      }),
    )
    .optional(),
  devices: z
    .array(
      z.object({
        id: z.number(),
        name: z.string().optional(),
        pci_address: z.string().optional(),
        power_usage: z.number().nullable().optional(),
        temperature: z
          .object({
            core: z.number().nullable().optional(),
            memory: z.number().nullable().optional(),
          })
          .optional(),
        fan_speed: z.number().nullable().optional(),
        clocks: z
          .object({
            core: z.number().nullable().optional(),
            memory: z.number().nullable().optional(),
          })
          .optional(),
        hashrate: z.record(z.string(), z.number().nullable()).optional(),
      }),
    )
    .optional(),
});

export const rigel: MinerAdapter = {
  id: "rigel",
  displayName: "Rigel",
  processNames: ["rigel.exe", "rigel"],
  capabilities: { coreLock: true, coreOffset: true, memLock: true, memOffset: true, powerLimit: true },
  stop: "ctrl-c",
  devFee: () => 0.01,

  launch(p: MinerProfileInput) {
    const algo = ALGOS[p.coin];
    if (!algo) throw new Error(`Rigel adapter doesn't know the algorithm for "${p.coin}" yet`);
    const args = [
      "-a",
      algo,
      "-o",
      p.pool.url,
      "-u",
      p.wallet,
      "-w",
      p.worker,
      "--api-bind",
      `127.0.0.1:${p.apiPort}`,
      "--no-tui",
    ];
    const c = p.clocks ?? {};
    if (c.coreLockMHz) args.push("--lock-cclock", String(c.coreLockMHz));
    if (c.coreOffsetMHz !== undefined) args.push("--cclock", String(c.coreOffsetMHz));
    if (c.memLockMHz) args.push("--lock-mclock", String(c.memLockMHz));
    if (c.memOffsetMHz !== undefined) args.push("--mclock", String(c.memOffsetMHz));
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
    const d = expectShape(ApiSchema, raw, "Rigel API");
    const hrEntries = Object.values(d.hashrate ?? {}).filter((v): v is number => v != null);
    const hashrate = hrEntries[0] ?? 0;
    const stats = Object.values(d.solution_stat ?? {});
    const accepted = stats.reduce((s, x) => s + x.accepted, 0);
    const rejected = stats.reduce((s, x) => s + x.rejected, 0);
    const devs = d.devices ?? [];
    const devices = devs.map((dev) => {
      const h = Object.values(dev.hashrate ?? {}).find((v): v is number => v != null) ?? 0;
      return {
        index: dev.id,
        hashrate: h,
        ...(dev.name ? { name: dev.name } : {}),
        ...(dev.pci_address ? { pci: dev.pci_address } : {}),
      };
    });
    const gpus: GpuReading[] = devs.map((dev) => ({
      index: dev.id,
      name: dev.name ?? `GPU ${dev.id}`,
      watts: dev.power_usage ?? null,
      tempC: dev.temperature?.core ?? null,
      memTempC: dev.temperature?.memory ?? null,
      fanPct: dev.fan_speed ?? null,
      coreMHz: dev.clocks?.core ?? null,
      memMHz: dev.clocks?.memory ?? null,
      vendor: "nvidia",
    }));
    return {
      miner: "rigel",
      ...(d.version ? { version: d.version } : {}),
      hashrate,
      accepted,
      rejected,
      stale: 0,
      ...(devices.length ? { devices } : {}),
      ...(gpus.length ? { gpus } : {}),
    };
  },
};
