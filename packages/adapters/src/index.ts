import type { MinerAdapter, PoolAdapter, PriceAdapter } from "@minerdeck/core";
import { bzminer } from "./miners/bzminer.js";
import { krig } from "./miners/krig.js";
import { lolminer } from "./miners/lolminer.js";
import { rigel } from "./miners/rigel.js";
import { kryptex } from "./pools/kryptex.js";
import { twominers } from "./pools/twominers.js";
import { createCoinbase } from "./prices/coinbase.js";
import { createCoinGecko } from "./prices/coingecko.js";

export { krig } from "./miners/krig.js";
export { bzminer, parseBzminerLog } from "./miners/bzminer.js";
export { lolminer } from "./miners/lolminer.js";
export { rigel } from "./miners/rigel.js";
export { kryptex } from "./pools/kryptex.js";
export { twominers } from "./pools/twominers.js";
export { coinbase, createCoinbase, type WsFactory, type WsLike } from "./prices/coinbase.js";
export { coingecko, createCoinGecko } from "./prices/coingecko.js";
export {
  NVIDIA_SMI_ARGS,
  NVIDIA_SMI_QUERY,
  createNvidiaSmi,
  parseNvidiaSmi,
  type Exec,
} from "./sensors/nvidia-smi.js";
export { createAmdSmi, parseRocmSmiJson } from "./sensors/amd-smi.js";
export { createNtfy, type Post } from "./notifiers/ntfy.js";
export { createTelegram, createWebhook } from "./notifiers/webhook.js";
export {
  createSmartPlug,
  parseShellyGen1,
  parseShellyGen2,
  parseTasmota,
  type SmartPlugOptions,
  type SmartPlugType,
} from "./power/smartplug.js";
export { parseHashrate } from "./util.js";

/** Built-in adapters by id. */
export const miners: Record<string, MinerAdapter> = {
  [krig.id]: krig,
  [bzminer.id]: bzminer,
  [lolminer.id]: lolminer,
  [rigel.id]: rigel,
};
export const pools: Record<string, PoolAdapter> = {
  [kryptex.id]: kryptex,
  [twominers.id]: twominers,
};

/** Build a configured PriceAdapter by id (defaults to Coinbase). */
export function createPriceAdapter(id: string, overrides?: Record<string, string>): PriceAdapter {
  if (id === "coinbase") return createCoinbase(undefined, overrides);
  if (id === "coingecko") return createCoinGecko(overrides);
  throw new Error(`unknown price adapter "${id}"`);
}
