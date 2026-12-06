/**
 * AMD GPU sensor via `rocm-smi --json` (Linux ROCm).
 * Caches unavailability after ENOENT (or on Windows) so it never spawns a failing process every 2s.
 */
import type { GpuReading, GpuSensor } from "@minerdeck/core";
import type { Exec } from "./nvidia-smi.js";

function numOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const cleaned = v.replace(/[^0-9.+-]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function firstMetric(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    if (k in obj) {
      const v = numOrNull(obj[k]);
      if (v != null) return v;
    }
  }
  return null;
}

/** Parse `rocm-smi --showtemp --showpower --showuse --showfan --showclocks --showproductname --json`. */
export function parseRocmSmiJson(text: string): GpuReading[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const out: GpuReading[] = [];
  for (const [cardKey, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^card\d+$/i.test(cardKey) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const index = Number(cardKey.slice(4));
    const name =
      (typeof rec["Card series"] === "string" && rec["Card series"]) ||
      (typeof rec["Card model"] === "string" && rec["Card model"]) ||
      `AMD GPU ${index}`;
    out.push({
      index,
      name: name.trim(),
      watts: firstMetric(rec, [
        "Average Graphics Package Power (W)",
        "Current Socket Graphics Package Power (W)",
        "Power (W)",
      ]),
      tempC: firstMetric(rec, ["Temperature (Sensor edge) (C)", "Temperature (Sensor junction) (C)"]),
      memTempC: firstMetric(rec, ["Temperature (Sensor memory) (C)"]),
      fanPct: firstMetric(rec, ["Fan speed (%)", "Fan Speed (%)"]),
      coreMHz: firstMetric(rec, ["sclk clock speed:", "Current sclk (MHz)"]),
      memMHz: firstMetric(rec, ["mclk clock speed:", "Current mclk (MHz)"]),
      utilPct: firstMetric(rec, ["GPU use (%)", "GPU Activity (%)"]),
      vendor: "amd",
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

export function createAmdSmi(exec: Exec): GpuSensor {
  let unavailable = false;
  return {
    id: "amd-smi",
    async read() {
      if (unavailable) return [];
      try {
        const out = await exec("rocm-smi", [
          "--showtemp",
          "--showpower",
          "--showuse",
          "--showfan",
          "--showclocks",
          "--showproductname",
          "--json",
        ]);
        return parseRocmSmiJson(out);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || /ENOENT/i.test((e as Error)?.message ?? "")) {
          unavailable = true;
        }
        return [];
      }
    },
  };
}
