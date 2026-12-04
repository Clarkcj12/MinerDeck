/**
 * Temperature display units. MinerDeck stores and compares every temperature in °C (sensor
 * readings, thresholds, the ledger); °F is only a presentation choice (`config.tempUnit`).
 */
export type TempUnit = "C" | "F";

export const cToF = (c: number): number => (c * 9) / 5 + 32;

/** °F → °C at 0.1 °C precision: every whole °F round-trips back to the same whole °F. */
export const fToC = (f: number): number => Math.round((((f - 32) * 5) / 9) * 10) / 10;

/** "71°C" / "160°F" in whole degrees (some drivers report tenths); "–" when unknown. */
export function formatTemp(tempC: number | null | undefined, unit: TempUnit = "C"): string {
  if (tempC == null || !Number.isFinite(tempC)) return "–";
  return `${Math.round(unit === "F" ? cToF(tempC) : tempC)}°${unit}`;
}
