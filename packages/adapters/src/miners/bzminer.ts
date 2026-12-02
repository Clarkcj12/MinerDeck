/**
 * BzMiner. Stats come from its log (`-o log`), which includes its own sensor table — that
 * works for AMD and Intel GPUs too. Dev fee 2% (Pearl).
 * Never call `bzminer --oc-reset` from code: run detached it starts the full launcher and hangs.
 */
import path from "node:path";
import type { GpuReading, MinerAdapter, MinerProfileInput } from "@minerdeck/core";
import { parseHashrate } from "../util.js";

/** "2026-11-30 04:53:37.548 INFO: pearl hashrate 121.01th  shares=117" */
const RATE = /(\w+) hashrate ([0-9.]+)\s*([kmgtpe]?h)\b\s+shares=(\d+)/gi;
/** "|  1:0 |  i0 | 1m09s | 117/0/0 | ..." or "| smry | ..." — accepted/rejected/pending */
const ROW = /^\|\s*>?(smry|\d+:\d+)\s*\|[^|]*\|[^|]*\|\s*(\d+)\/(\d+)\/(\d+)\s*\|/gm;
/** "| >1:0 | GeForce RTX 5070 | free | total | core | mem | fan | 179.5w | 62C core, ..." */
const DEVICE = /^\|\s*>?(\d+):(\d+)\s*\|\s*([^|]+?)\s*\|(?:[^|]*\|){5}\s*([0-9.]+)w\s*\|\s*(\d+)C/gm;

/** Coin id → bzminer algorithm name. */
const ALGOS: Record<string, string> = { pearl: "pearl" };

export function parseBzminerLog(text: string) {
  const rates = [...text.matchAll(RATE)];
  const last = rates.at(-1);
  if (!last) return null;
  const rows = [...text.matchAll(ROW)];
  const summary = rows.filter((r) => r[1] === "smry").at(-1) ?? rows.at(-1);
  const gpus = new Map<string, GpuReading>();
  for (const m of text.matchAll(DEVICE)) {
    const pci = `${m[1]}:${m[2]}`;
    const existing = gpus.get(pci);
    const index = existing ? existing.index : gpus.size;
    gpus.set(pci, { index, name: m[3]!, watts: Number(m[4]), tempC: Number(m[5]), vendor: "unknown" });
  }
  return {
    hashrate: parseHashrate(last[2]!, last[3]!),
    accepted: summary ? Number(summary[2]) : Number(last[4]),
    rejected: summary ? Number(summary[3]) : 0,
    gpus: [...gpus.values()],
  };
}

export const bzminer: MinerAdapter = {
  id: "bzminer",
  displayName: "BzMiner",
  processNames: ["bzminer.exe", "bzminer"],
  capabilities: { coreLock: true, coreOffset: true, memLock: true, memOffset: true, powerLimit: true },
  stop: "ctrl-c",
  devFee: () => 0.02,

  launch(p: MinerProfileInput) {
    const algo = ALGOS[p.coin];
    if (!algo) throw new Error(`bzminer adapter doesn't know the algorithm for "${p.coin}" yet`);
    const args = ["-a", algo, "-p", p.pool.url, "-w", `${p.wallet}/${p.worker}`, "--pass", "x", "-o", "log"];
    const c = p.clocks ?? {};
    if (c.coreLockMHz) args.push("--oc-lock-core-clock", String(c.coreLockMHz));
    if (c.coreOffsetMHz !== undefined) args.push("--oc-core-clock-offset", String(c.coreOffsetMHz));
    if (c.memLockMHz) args.push("--oc-lock-memory-clock", String(c.memLockMHz));
    if (c.memOffsetMHz !== undefined) args.push("--oc-memory-clock-offset", String(c.memOffsetMHz));
    if (c.powerLimitW) args.push("--oc-power-limit", String(c.powerLimitW));
    args.push(...(p.extraArgs ?? []));
    return { exe: p.exePath, args, cwd: path.dirname(p.exePath) };
  },

  async read(ctx) {
    if (!ctx.readTail || !ctx.logPath) return null;
    const tail = await ctx.readTail(ctx.logPath, 65_536, 120);
    if (!tail) return null;
    const s = parseBzminerLog(tail);
    if (!s) return null;
    return {
      miner: "bzminer",
      hashrate: s.hashrate,
      accepted: s.accepted,
      rejected: s.rejected,
      stale: 0,
      ...(s.gpus.length ? { gpus: s.gpus } : {}),
    };
  },
};
