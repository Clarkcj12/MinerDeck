import type { MinerAdapter, PoolAdapter } from "@minerdeck/core";
import { bzminer } from "./miners/bzminer.js";
import { krig } from "./miners/krig.js";
import { kryptex } from "./pools/kryptex.js";

export { krig } from "./miners/krig.js";
export { bzminer, parseBzminerLog } from "./miners/bzminer.js";
export { kryptex } from "./pools/kryptex.js";
export { coinbase, createCoinbase, type WsFactory, type WsLike } from "./prices/coinbase.js";
export { createNvidiaSmi, parseNvidiaSmi, type Exec } from "./sensors/nvidia-smi.js";
export { createNtfy, type Post } from "./notifiers/ntfy.js";
export { parseHashrate } from "./util.js";

/** Built-in adapters by id. */
export const miners: Record<string, MinerAdapter> = { [krig.id]: krig, [bzminer.id]: bzminer };
export const pools: Record<string, PoolAdapter> = { [kryptex.id]: kryptex };
