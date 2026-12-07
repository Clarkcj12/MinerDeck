/** NVIDIA GPU sensor via `nvidia-smi` (ships with the driver on Windows and Linux). */
import type { GpuReading, GpuSensor } from "@minerdeck/core";

export type Exec = (cmd: string, args: string[]) => Promise<string>;

export const NVIDIA_SMI_QUERY =
  "index,power.draw,temperature.gpu,clocks.sm,clocks.mem,utilization.gpu,fan.speed,name";

export const NVIDIA_SMI_ARGS = [`--query-gpu=${NVIDIA_SMI_QUERY}`, "--format=csv,noheader,nounits"];

const val = (s: string | undefined): number | null => {
  const n = Number(s?.trim());
  return s === undefined || s.trim() === "" || s.includes("N/A") || !Number.isFinite(n) ? null : n;
};

function looksLikeMetric(s: string | undefined): boolean {
  if (s === undefined) return false;
  const t = s.trim();
  if (t === "" || t.includes("N/A") || /not supported/i.test(t)) return true;
  return Number.isFinite(Number(t));
}

export function parseNvidiaSmi(csv: string): GpuReading[] {
  return csv
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((line) => {
      const f = line.split(",");
      // Support both 8-column (with fan.speed) and legacy 7-column CSV outputs.
      const hasFan = f.length >= 8 && looksLikeMetric(f[6]);
      const name = (hasFan ? f.slice(7) : f.slice(6)).join(",").trim();
      return {
        index: Number(f[0]),
        name,
        watts: val(f[1]),
        tempC: val(f[2]),
        coreMHz: val(f[3]),
        memMHz: val(f[4]),
        utilPct: val(f[5]),
        ...(hasFan ? { fanPct: val(f[6]) } : {}),
        vendor: "nvidia" as const,
      };
    })
    .filter((g) => Number.isInteger(g.index));
}

export function createNvidiaSmi(exec: Exec): GpuSensor {
  return {
    id: "nvidia-smi",
    async read() {
      try {
        return parseNvidiaSmi(await exec("nvidia-smi", NVIDIA_SMI_ARGS));
      } catch {
        return []; // no NVIDIA driver on this machine
      }
    },
  };
}
