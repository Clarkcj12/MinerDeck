/**
 * Mining economics. Pure functions, no I/O.
 *
 * Attribution rule: earnings are always computed per machine/worker from *its own* hashrate.
 * Never split an account total across machines — account totals mix every worker.
 */
import type { NetworkStats } from "./types.js";

const SECONDS_PER_DAY = 86_400;

/**
 * Expected coins per day for a hashrate:
 *   H / H_net × blocks/day × reward × (1 − pool fee) × (1 − dev fee)
 */
export function coinsPerDay(hashrate: number, net: NetworkStats, devFee = 0): number {
  if (!(hashrate > 0) || !(net.hashrate > 0) || !(net.blockTimeSec > 0)) return 0;
  const blocksPerDay = SECONDS_PER_DAY / net.blockTimeSec;
  return (hashrate / net.hashrate) * blocksPerDay * net.blockReward * (1 - net.poolFee) * (1 - devFee);
}

/** kWh used per day at a constant draw. */
export function kwhPerDay(watts: number): number {
  return watts > 0 ? (watts * 24) / 1000 : 0;
}

/** Power cost per day in fiat at a flat tariff. */
export function powerCostPerDay(watts: number, pricePerKwh: number): number {
  return kwhPerDay(watts) * pricePerKwh;
}

export interface HeatingOffset {
  /** Share of mining power cost that replaces heating you'd buy anyway (heat pump ≈ 0.3–0.4, resistance ≈ 1). */
  offsetFraction: number;
  /** Months (1–12) when the heating is on. */
  months: number[];
}

/** Value of mining heat that offsets home heating, for the given date. */
export function heatCredit(powerCost: number, heating: HeatingOffset | undefined, at: Date): number {
  if (!heating || heating.offsetFraction <= 0) return 0;
  return heating.months.includes(at.getMonth() + 1) ? powerCost * heating.offsetFraction : 0;
}

/** Coin price at which mining exactly pays for its electricity. Null when there's no output. */
export function breakEvenPrice(powerCostPerDayFiat: number, coinsPerDayValue: number): number | null {
  return coinsPerDayValue > 0 ? powerCostPerDayFiat / coinsPerDayValue : null;
}

export interface MachineEconomicsInput {
  hashrate: number;
  watts: number | null;
  devFee: number;
}

export interface MachineEconomics {
  coinsPerDay: number;
  revenuePerDay: number;
  /** Null when the machine's wattage is unknown — shown as "n/a", never guessed. */
  powerCostPerDay: number | null;
  profitPerDay: number | null;
  breakEven: number | null;
}

export function machineEconomics(
  m: MachineEconomicsInput,
  net: NetworkStats,
  price: number,
  pricePerKwh: number,
): MachineEconomics {
  const coins = coinsPerDay(m.hashrate, net, m.devFee);
  const revenue = coins * price;
  const power = m.watts == null ? null : powerCostPerDay(m.watts, pricePerKwh);
  return {
    coinsPerDay: coins,
    revenuePerDay: revenue,
    powerCostPerDay: power,
    profitPerDay: power == null ? null : revenue - power,
    breakEven: power == null ? null : breakEvenPrice(power, coins),
  };
}

/**
 * Score for auto-tuning: profit per day of a measured setting.
 * `fiatPerHashDay` = coinsPerDay(1 H/s) × price, computed once by the caller.
 */
export function tuneScore(
  hashrate: number,
  watts: number,
  fiatPerHashDay: number,
  pricePerKwh: number,
): number {
  return hashrate * fiatPerHashDay - powerCostPerDay(watts, pricePerKwh);
}

/** Hours until the next payout, from pending balance and expected daily earnings. */
export function hoursToPayout(balance: number, threshold: number, coinsPerDayTotal: number): number | null {
  if (coinsPerDayTotal <= 0) return null;
  return (Math.max(0, threshold - balance) / coinsPerDayTotal) * 24;
}

/** Projected kWh for the whole month: measured so far + current draw for the remaining time. */
export function monthProjectionKwh(measuredKwh: number, currentWatts: number, now: Date): number {
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const remainingHours = (end.getTime() - now.getTime()) / 3_600_000;
  return measuredKwh + (currentWatts * remainingHours) / 1000;
}

// ------------------------------------------------------------------ units
const UNITS: Array<[number, string]> = [
  [1e18, "EH/s"],
  [1e15, "PH/s"],
  [1e12, "TH/s"],
  [1e9, "GH/s"],
  [1e6, "MH/s"],
  [1e3, "kH/s"],
];

/** "121.6 TH/s" style formatting for display. */
export function formatHashrate(hs: number, digits = 1): string {
  for (const [div, unit] of UNITS) if (hs >= div) return `${(hs / div).toFixed(digits)} ${unit}`;
  return `${hs.toFixed(digits)} H/s`;
}
