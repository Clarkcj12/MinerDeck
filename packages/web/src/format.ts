const UNITS: Array<[number, string]> = [
  [1e18, "EH/s"],
  [1e15, "PH/s"],
  [1e12, "TH/s"],
  [1e9, "GH/s"],
  [1e6, "MH/s"],
  [1e3, "kH/s"],
];

/** GPU temperature in whole degrees: some drivers (e.g. laptop GPUs) report tenths. */
export function fmtTempC(c: number | null | undefined): string {
  return c == null || !Number.isFinite(c) ? "–" : `${Math.round(c)}°C`;
}

export function fmtNum(x: number | null | undefined, digits = 1): string {
  if (x == null || Number.isNaN(x)) return "--";
  return x.toFixed(digits);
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
