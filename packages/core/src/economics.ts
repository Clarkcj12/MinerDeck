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

export interface PayoutEstimate {
  /**
   * ready    — confirmed balance already reached the threshold; waiting for the pool's payout run
   * maturing — pending rewards will cover the shortfall as their blocks confirm
   * earning  — more has to be mined first, then it must mature too
   * unknown  — not enough data (e.g. nothing is mining)
   */
  state: "ready" | "maturing" | "earning" | "unknown";
  hours: number | null;
}

/**
 * When the *confirmed* balance reaches the payout threshold. Pools pay on confirmed rewards only;
 * pending (unconfirmed) rewards wait for their blocks to mature (Kryptex Pearl: ~5.4 h).
 *
 * Model: pending rewards were earned at an even rate over the last maturation window, so they
 * confirm oldest-first at `pending / maturationSec` per second. Newly mined coins confirm one
 * maturation period after they're earned.
 */
export function estimatePayout(a: {
  confirmed: number;
  pending: number;
  threshold: number;
  maturationSec: number;
  coinsPerDay: number;
}): PayoutEstimate {
  const need = a.threshold - a.confirmed;
  if (need <= 0) return { state: "ready", hours: 0 };
  const pending = Math.max(0, a.pending);
  if (pending >= need && pending > 0) {
    return { state: "maturing", hours: (need * a.maturationSec) / pending / 3600 };
  }
  if (a.coinsPerDay <= 0) return { state: "unknown", hours: null };
  const stillToEarn = need - pending;
  return { state: "earning", hours: ((stillToEarn / a.coinsPerDay) * 86_400 + a.maturationSec) / 3600 };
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
