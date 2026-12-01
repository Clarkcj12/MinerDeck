import { describe, expect, it } from "vitest";
import { exchangeSymbol } from "./symbols.js";

describe("exchangeSymbol", () => {
  it("maps Pearl to PEARL-USD on Coinbase", () => {
    expect(exchangeSymbol("coinbase", "pearl")).toBe("PEARL-USD");
  });

  it("refuses an override that points Pearl at Perle's ticker", () => {
    expect(() => exchangeSymbol("coinbase", "pearl", "USD", { pearl: "PRL" })).toThrow(/perle/i);
  });

  it("returns null for unlisted coins instead of guessing", () => {
    expect(exchangeSymbol("coinbase", "some-new-coin")).toBeNull();
    expect(exchangeSymbol("unknown-exchange", "pearl")).toBeNull();
  });

  it("accepts explicit overrides for coins it doesn't know", () => {
    expect(exchangeSymbol("coinbase", "some-new-coin", "USD", { "some-new-coin": "snc" })).toBe("SNC-USD");
  });
});
