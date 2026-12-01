/** NVIDIA GPU sensor via `nvidia-smi` (ships with the driver on Windows and Linux). */
import type { GpuReading, GpuSensor } from "@minerdeck/core";

export type Exec = (cmd: string, args: string[]) => Promise<string>;

const QUERY = "index,power.draw,temperature.gpu,clocks.sm,clocks.mem,utilization.gpu,name";

const val = (s: string | undefined): number | null => {
  const n = Number(s?.trim());
  return s === undefined || s.trim() === "" || s.includes("N/A") || !Number.isFinite(n) ? null : n;
};

export function parseNvidiaSmi(csv: string): GpuReading[] {
  return csv
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((line) => {
      const f = line.split(",");
      // The name is last and may itself contain commas.
      const name = f.slice(6).join(",").trim();
      return {
        index: Number(f[0]),
        name,
        watts: val(f[1]),
        tempC: val(f[2]),
        coreMHz: val(f[3]),
        memMHz: val(f[4]),
        utilPct: val(f[5]),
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
        return parseNvidiaSmi(
          await exec("nvidia-smi", [`--query-gpu=${QUERY}`, "--format=csv,noheader,nounits"]),
        );
      } catch {
        return []; // no NVIDIA driver on this machine
      }
    },
  };
}
