import type { z } from "zod";

/** Parse an external payload; a changed API becomes a clear error instead of wrong numbers. */
export function expectShape<T extends z.ZodType>(schema: T, data: unknown, what: string): z.infer<T> {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const first = r.error.issues[0];
  throw new Error(`${what}: unexpected response (${first?.path.join(".") || "root"}: ${first?.message})`);
}

/** Numbers that some APIs send as strings ("120095990063213.22"). */
export function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${String(v)}`);
  return n;
}

const SI: Record<string, number> = { "": 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12, p: 1e15, e: 1e18 };

/** "121.01th" / "83.77gh" / "5.2 MH/s" → H/s. */
export function parseHashrate(value: string, unit: string): number {
  const prefix = unit
    .trim()
    .toLowerCase()
    .replace(/h(\/s)?$/, "");
  const mult = SI[prefix];
  if (mult === undefined) throw new Error(`unknown hashrate unit "${unit}"`);
  return num(value) * mult;
}
