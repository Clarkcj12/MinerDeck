import { parseConfig, type Config, type NetworkStats } from "@minerdeck/core";

export const TH = 1e12;

export const PEARL_NET: NetworkStats = {
  coin: "pearl",
  hashrate: 97_499_204_945_785_550_000,
  blockTimeSec: 194,
  blockReward: 2129.38109483,
  poolFee: 0.03,
};

export function testConfig(overrides: Record<string, unknown> = {}): Config {
  return parseConfig({
    version: 1,
    coin: "pearl",
    wallet: "prl1EXAMPLEWALLETxxxxxxxxxxxx",
    pool: { adapter: "kryptex" },
    electricity: { pricePerKwh: 0.176, heating: { offsetFraction: 0.4, months: [11, 12, 1, 2, 3] } },
    machine: {
      name: "desktop",
      autostartProfile: "tuned",
      profiles: {
        tuned: {
          name: "KRig tuned",
          miner: "krig",
          exePath: "C:\\Mining\\krig\\krig-miner.exe",
          pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
          worker: "rtx5070-krig",
        },
        stock: {
          name: "KRig stock",
          miner: "krig",
          exePath: "C:\\Mining\\krig\\krig-miner.exe",
          pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
          worker: "rtx5070-krig",
        },
      },
    },
    ...overrides,
  });
}
