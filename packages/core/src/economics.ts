/**
 * Mining economics. Pure functions, no I/O.
 *
 * Attribution rule: earnings are always computed per machine/worker from *its own* hashrate.
 * Never split an account total across machines — account totals mix every worker.
 */
import type { ScheduleRule, TouRule } from "./config.js";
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
  /** Hours until the confirmed balance reaches the threshold (0 when ready). */
  confirmedInHours: number | null;
  /** When the payout is expected: the pool's next payout run after that, if it has a schedule. */
  payoutAt: Date | null;
}

/** A pool's payout batch schedule, e.g. Kryptex: every 60 min at minute 9. */
export interface PayoutRun {
  everyMinutes: number;
  atMinute: number;
}

/** First payout run at or after `from`. */
export function nextPayoutRun(from: Date, run: PayoutRun): Date {
  const minute = 60_000;
  const t = Math.ceil(from.getTime() / minute) * minute; // runs are on whole minutes
  const sinceAnchor = (t / minute - run.atMinute) % run.everyMinutes;
  const wait =
    sinceAnchor === 0 ? 0 : run.everyMinutes - ((sinceAnchor + run.everyMinutes) % run.everyMinutes);
  return new Date(t + wait * minute);
}

/**
 * When the payout arrives. Pools pay on *confirmed* rewards only; pending (unconfirmed) rewards
 * wait for their blocks to mature (Kryptex Pearl: ~5.4 h), and many pools then pay in batches
 * (Kryptex: hourly at :09).
 *
 * Model: pending rewards were earned at an even rate over the last maturation window, so they
 * confirm oldest-first at `pending / maturationSec` per second. Newly mined coins confirm one
 * maturation period after they're earned. The result is rounded up to the next payout run.
 */
export function estimatePayout(
  a: {
    confirmed: number;
    pending: number;
    threshold: number;
    maturationSec: number;
    coinsPerDay: number;
    payoutRun?: PayoutRun | undefined;
  },
  now: Date = new Date(),
): PayoutEstimate {
  const at = (hours: number) => {
    const confirmedAt = new Date(now.getTime() + hours * 3_600_000);
    return a.payoutRun ? nextPayoutRun(confirmedAt, a.payoutRun) : confirmedAt;
  };
  const need = a.threshold - a.confirmed;
  if (need <= 0) return { state: "ready", confirmedInHours: 0, payoutAt: at(0) };
  const pending = Math.max(0, a.pending);
  if (pending >= need && pending > 0) {
    const h = (need * a.maturationSec) / pending / 3600;
    return { state: "maturing", confirmedInHours: h, payoutAt: at(h) };
  }
  if (a.coinsPerDay <= 0) return { state: "unknown", confirmedInHours: null, payoutAt: null };
  const h = (((need - pending) / a.coinsPerDay) * 86_400 + a.maturationSec) / 3600;
  return { state: "earning", confirmedInHours: h, payoutAt: at(h) };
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

/** True when `at` (local time) falls inside a day/hour window (supports overnight wraparound). */
export function matchesTimeWindow(
  rule: { days?: number[] | undefined; startHour: number; endHour: number },
  at: Date,
): boolean {
  const hr = at.getHours();
  const day = at.getDay();
  if (rule.startHour < rule.endHour) {
    if (rule.days?.length && !rule.days.includes(day)) return false;
    return hr >= rule.startHour && hr < rule.endHour;
  }
  // Overnight window (e.g. 22 -> 6): matches [startHour..23] on `day`, or [0..endHour-1] when yesterday was in `days`.
  if (hr >= rule.startHour) {
    return !rule.days?.length || rule.days.includes(day);
  }
  if (hr < rule.endHour) {
    const yesterday = (day + 6) % 7;
    return !rule.days?.length || rule.days.includes(yesterday);
  }
  return false;
}

/** Active electricity tariff ($/kWh) at `at`, honoring optional Time-of-Use rules. */
export function effectiveTariff(
  electricity: { pricePerKwh: number; tou?: TouRule[] | undefined },
  at: Date = new Date(),
): number {
  if (electricity.tou?.length) {
    for (const rule of electricity.tou) {
      if (matchesTimeWindow(rule, at)) return rule.pricePerKwh;
    }
  }
  return electricity.pricePerKwh;
}

/** First matching mining schedule rule at `at`, or null if none active. */
export function activeSchedule(
  schedules: readonly ScheduleRule[] | undefined,
  at: Date = new Date(),
): ScheduleRule | null {
  if (!schedules?.length) return null;
  for (const rule of schedules) {
    if (matchesTimeWindow(rule, at)) return rule;
  }
  return null;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  CAD: "CA$",
  AUD: "A$",
  JPY: "¥",
  CHF: "CHF ",
};

/** Compact fiat formatting respecting configured ISO currency code. */
export function formatFiat(amount: number, currency = "USD", digits = 2): string {
  const code = currency.toUpperCase();
  const sym = CURRENCY_SYMBOLS[code];
  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount).toFixed(digits);
  return sym ? `${sign}${sym}${abs}` : `${sign}${abs} ${code}`;
}

/** Hardware ROI & payback estimate given purchase cost, cumulative net profit, and live daily profit. */
export interface HardwareRoi {
  cost: number;
  recovered: number;
  remaining: number;
  pctRecovered: number;
  paybackDays: number | null;
}

export function hardwareRoi(input: {
  cost: number;
  realizedNet: number;
  dailyProfit: number;
}): HardwareRoi | null {
  if (!(input.cost > 0)) return null;
  const recovered = Math.max(0, input.realizedNet);
  const remaining = Math.max(0, input.cost - recovered);
  const pctRecovered = Math.min(100, (recovered / input.cost) * 100);
  const paybackDays = remaining <= 0 ? 0 : input.dailyProfit > 0 ? remaining / input.dailyProfit : null;
  return {
    cost: Math.round(input.cost * 100) / 100,
    recovered: Math.round(recovered * 100) / 100,
    remaining: Math.round(remaining * 100) / 100,
    pctRecovered: Math.round(pctRecovered * 10) / 10,
    paybackDays: paybackDays == null ? null : Math.ceil(paybackDays),
  };
}

/** "121.6 TH/s" style formatting for display. */
export function formatHashrate(hs: number, digits = 1): string {
  for (const [div, unit] of UNITS) if (hs >= div) return `${(hs / div).toFixed(digits)} ${unit}`;
  return `${hs.toFixed(digits)} H/s`;
}
