/**
 * KRig (Kryptex's miner). Stats from its HTTP API (`--api-port`).
 * Dev fee: 0% on Kryptex pools, 3% elsewhere (from `krig-miner --help`, v1.8.2).
 * Stops cleanly on Ctrl+C and restores the GPU settings it applied.
 */
import path from "node:path";
import { z } from "zod";
import type { MinerAdapter, MinerProfileInput } from "@minerdeck/core";
import { expectShape } from "../util.js";

const ApiSchema = z.object({
  miner_version: z.string().optional(),
  devices: z.array(
    z.object({
      index: z.number(),
      name: z.string().optional(),
      pci_address: z.string().optional(),
      algorithms: z.array(
        z.object({
          name: z.string(),
          hashrate: z.number(),
          shares: z.object({ accepted: z.number(), stale: z.number(), rejected: z.number() }),
        }),
      ),
    }),
  ),
});

export const krig: MinerAdapter = {
  id: "krig",
  displayName: "KRig",
  processNames: ["krig-miner.exe", "krig-miner"],
  capabilities: { coreLock: true, coreOffset: true, memLock: true, memOffset: true, powerLimit: true },
  stop: "ctrl-c",

  devFee: (pool) => (pool.adapter === "kryptex" ? 0 : 0.03),

  launch(p: MinerProfileInput) {
    const args = [
      "--url",
      p.pool.url,
      "--user",
      `${p.wallet}/${p.worker}`,
      "--coin",
      p.coin,
      "--api-port",
      String(p.apiPort),
      "--no-tui",
      "--no-telemetry",
    ];
    const c = p.clocks ?? {};
    if (c.coreLockMHz) args.push("--gpu-cclock", String(c.coreLockMHz));
    if (c.coreOffsetMHz !== undefined) args.push("--gpu-coffset", String(c.coreOffsetMHz));
    if (c.memLockMHz) args.push("--gpu-mclock", String(c.memLockMHz));
    if (c.memOffsetMHz !== undefined) args.push("--gpu-moffset", String(c.memOffsetMHz));
    if (c.powerLimitW) args.push("--gpu-plimit", String(c.powerLimitW));
    args.push(...(p.extraArgs ?? []));
    return { exe: p.exePath, args, cwd: path.dirname(p.exePath) };
  },

  async read(ctx) {
    let raw: unknown;
    try {
      raw = await ctx.http(`http://127.0.0.1:${ctx.apiPort}/`, { timeoutMs: 3000 });
    } catch {
      return null; // not running / API not up yet
    }
    const d = expectShape(ApiSchema, raw, "KRig API");
    let hashrate = 0;
    let accepted = 0;
    let stale = 0;
    let rejected = 0;
    const devices = d.devices.map((dev) => {
      const h = dev.algorithms.reduce((s, a) => s + a.hashrate, 0);
      for (const a of dev.algorithms) {
        accepted += a.shares.accepted;
        stale += a.shares.stale;
        rejected += a.shares.rejected;
      }
      hashrate += h;
      return {
        index: dev.index,
        hashrate: h,
        ...(dev.name ? { name: dev.name } : {}),
        ...(dev.pci_address ? { pci: dev.pci_address } : {}),
      };
    });
    return {
      miner: "krig",
      ...(d.miner_version ? { version: d.miner_version } : {}),
      hashrate,
      accepted,
      stale,
      rejected,
      devices,
    };
  },
};
