/**
 * Smart-plug / PDU wall-power adapters (Shelly Gen1, Shelly Gen2/Plus, Tasmota).
 * Measures true AC power draw at the wall (capturing PSU inefficiency + motherboard/CPU overhead
 * that GPU board sensors miss by 10–25%) and supports opt-in 5-second hard power-cycling.
 */
import type { HttpGet, PowerMeterAdapter, PowerReading } from "@minerdeck/core";

export type SmartPlugType = "shelly-gen1" | "shelly-gen2" | "tasmota";

export interface SmartPlugOptions {
  type: SmartPlugType;
  url: string;
  channel?: number;
  allowPowerCycle?: boolean;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asNum(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Parse Shelly Gen1 `/status` JSON. */
export function parseShellyGen1(raw: unknown, channel = 0): PowerReading | null {
  const obj = asObj(raw);
  const meters = Array.isArray(obj?.meters) ? obj.meters : [];
  const m = asObj(meters[channel]);
  const watts = asNum(m?.power);
  if (watts == null) return null;
  const totalWm = asNum(m?.total); // Shelly Gen1 reports watt-minutes
  return {
    watts,
    source: "wall",
    vendor: "shelly",
    ...(totalWm != null ? { totalKwh: Math.round((totalWm / 60_000) * 1000) / 1000 } : {}),
  };
}

/** Parse Shelly Gen2/Plus `/rpc/Switch.GetStatus?id=<channel>` JSON. */
export function parseShellyGen2(raw: unknown): PowerReading | null {
  const obj = asObj(raw);
  const watts = asNum(obj?.apower);
  if (watts == null) return null;
  const aenergy = asObj(obj?.aenergy);
  const totalWh = asNum(aenergy?.total);
  return {
    watts,
    source: "wall",
    vendor: "shelly",
    ...(totalWh != null ? { totalKwh: Math.round((totalWh / 1000) * 1000) / 1000 } : {}),
  };
}

/** Parse Tasmota `/cm?cmnd=Status%208` JSON. */
export function parseTasmota(raw: unknown): PowerReading | null {
  const obj = asObj(raw);
  const sns = asObj(obj?.StatusSNS);
  const energy = asObj(sns?.ENERGY);
  const watts = asNum(energy?.Power);
  if (watts == null) return null;
  const totalKwh = asNum(energy?.Total);
  return {
    watts,
    source: "wall",
    vendor: "tasmota",
    ...(totalKwh != null ? { totalKwh } : {}),
  };
}

export function createSmartPlug(opts: SmartPlugOptions): PowerMeterAdapter {
  const base = opts.url.replace(/\/+$/, "");
  const channel = opts.channel ?? 0;
  const allowPowerCycle = Boolean(opts.allowPowerCycle);

  return {
    id: opts.type,
    displayName:
      opts.type === "tasmota"
        ? "Tasmota Smart Plug"
        : opts.type === "shelly-gen2"
          ? "Shelly Plus (Gen2)"
          : "Shelly (Gen1)",
    allowPowerCycle,

    async read(http: HttpGet): Promise<PowerReading | null> {
      try {
        if (opts.type === "shelly-gen1") {
          return parseShellyGen1(await http(`${base}/status`, { timeoutMs: 2500 }), channel);
        }
        if (opts.type === "shelly-gen2") {
          return parseShellyGen2(
            await http(`${base}/rpc/Switch.GetStatus?id=${channel}`, { timeoutMs: 2500 }),
          );
        }
        return parseTasmota(await http(`${base}/cm?cmnd=Status%208`, { timeoutMs: 2500 }));
      } catch {
        return null;
      }
    },

    async powerCycle(http: HttpGet): Promise<void> {
      if (!allowPowerCycle) {
        throw new Error("power-cycle is disabled for this smart plug (set allowPowerCycle: true in config)");
      }
      if (opts.type === "shelly-gen1") {
        await http(`${base}/relay/${channel}?turn=off&timer=5`, { timeoutMs: 4000 });
        return;
      }
      if (opts.type === "shelly-gen2") {
        await http(`${base}/rpc/Switch.Set?id=${channel}&on=false&toggle_after=5`, { timeoutMs: 4000 });
        return;
      }
      const relayNum = channel + 1;
      const cmnd = encodeURIComponent(`Backlog Power${relayNum} Off; Delay 50; Power${relayNum} On`);
      await http(`${base}/cm?cmnd=${cmnd}`, { timeoutMs: 4000 });
    },
  };
}
