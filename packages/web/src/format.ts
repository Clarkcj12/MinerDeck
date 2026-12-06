const UNITS: Array<[number, string]> = [
  [1e18, "EH/s"],
  [1e15, "PH/s"],
  [1e12, "TH/s"],
  [1e9, "GH/s"],
  [1e6, "MH/s"],
  [1e3, "kH/s"],
];

export type TempUnit = "C" | "F";

// Mirrors @minerdeck/core's temperature helpers (the web bundle doesn't depend on core).
export const cToF = (c: number): number => (c * 9) / 5 + 32;
/** °F → °C at 0.1 °C precision, so every whole °F round-trips to the same whole °F. */
export const fToC = (f: number): number => Math.round((((f - 32) * 5) / 9) * 10) / 10;

/** Temperatures are stored in °C; show them in whole degrees of the chosen unit. */
export function fmtTemp(c: number | null | undefined, unit: TempUnit = "C"): string {
  if (c == null || !Number.isFinite(c)) return "–";
  return `${Math.round(unit === "F" ? cToF(c) : c)}°${unit}`;
}

/**
 * A °C threshold as shown in a settings input: whole °F (every whole °F round-trips through the
 * 0.1 °C stored value), or °C to one decimal so a value saved from °F (e.g. 83.3) isn't hidden.
 */
export const tempInputValue = (c: number, unit: TempUnit): number =>
  unit === "F" ? Math.round(cToF(c)) : Math.round(c * 10) / 10;

/** A settings input's number back to °C for storage. */
export const tempFromInput = (v: number, unit: TempUnit): number => (unit === "F" ? fToC(v) : v);

/** Suggest °F for US browsers, °C everywhere else. */
export function defaultTempUnit(
  locale: string = typeof navigator === "undefined" ? "" : navigator.language,
): TempUnit {
  // Region "US" anywhere in the tag, e.g. en-US, es-US, en-US-u-ca-gregory, en-US-posix.
  let region: string | undefined;
  try {
    region = locale ? new Intl.Locale(locale).region : undefined;
  } catch {
    region = /(?:^|-)US(?:-|$)/i.exec(locale) ? "US" : undefined; // not a valid BCP 47 tag
  }
  return region?.toUpperCase() === "US" ? "F" : "C";
}

export function fmtNum(x: number | null | undefined, digits = 1): string {
  if (x == null || Number.isNaN(x)) return "--";
  return x.toFixed(digits);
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

export function currencySymbol(currency = "USD"): string {
  const code = currency.toUpperCase();
  return CURRENCY_SYMBOLS[code] ?? `${code} `;
}

export function fmtMoney(x: number | null | undefined, currency = "USD", digits = 2): string {
  if (x == null || Number.isNaN(x)) return "--";
  const code = currency.toUpperCase();
  const sym = CURRENCY_SYMBOLS[code];
  const sign = x < 0 ? "-" : "";
  const abs = Math.abs(x).toFixed(digits);
  return sym ? `${sign}${sym}${abs}` : `${sign}${abs} ${code}`;
}

export function fmtHashrate(hs: number | null | undefined, digits = 1): string {
  if (hs == null || Number.isNaN(hs) || hs <= 0) return "--";
  for (const [div, unit] of UNITS) {
    if (hs >= div) return `${(hs / div).toFixed(digits)} ${unit}`;
  }
  return `${hs.toFixed(digits)} H/s`;
}

/** Choose a single divisor + unit label for a set of H/s values (used on shared-Y charts). */
export function pickHashrateUnit(values: number[]): { div: number; unit: string } {
  const max = values.reduce((a, b) => (b > a ? b : a), 0);
  for (const [div, unit] of UNITS) {
    if (max >= div) return { div, unit: ` ${unit.replace("/s", "")}` };
  }
  return { div: 1, unit: " H" };
}

export function fmtRemaining(untilMs: number, nowMs = Date.now()): string {
  const sec = Math.max(0, Math.round((untilMs - nowMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.ceil((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function fmtDateTime(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour12: false });
}

export function fmtPayoutEta(
  payout: { state: "ready" | "maturing" | "earning" | "unknown"; payoutAt: string | null },
  maturationSec?: number,
): string {
  if (!payout.payoutAt || payout.state === "unknown") return "--";
  const timeStr = new Date(payout.payoutAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (payout.state === "ready") return `${timeStr} (confirmed — next payout run)`;
  if (payout.state === "maturing") return `~${timeStr} (pending confirming)`;
  const matH = maturationSec ? `~${(maturationSec / 3600).toFixed(1)} h to confirm` : "maturing";
  return `~${timeStr} (still mining, then ${matH})`;
}
