/**
 * Coin ↔ exchange symbol map.
 *
 * Tickers collide across projects, so lookups are explicit per exchange and never guessed
 * from a ticker string. Example from real use: Coinbase lists Pearl as "PEARL"; Coinbase's
 * "PRL" is Perle, a different coin worth ~4% as much. Guessing "PRL" would show a 96% loss.
 */
import type { CoinId } from "./types.js";

/**
 * exchange id → coin id → base asset symbol on that exchange.
 * Only listings that were verified against the exchange belong here; anything else must come
 * from a user override (config `price.symbols`) so a wrong guess is visible and deliberate.
 */
const BASES: Record<string, Record<CoinId, string>> = {
  coinbase: {
    pearl: "PEARL", // verified 2026-11-30: PEARL-USD ≈ $1.70; PRL-USD is Perle (~$0.07)
    bitcoin: "BTC",
    litecoin: "LTC",
    "ethereum-classic": "ETC",
    zcash: "ZEC",
  },
  coingecko: {
    bitcoin: "bitcoin",
    litecoin: "litecoin",
    "ethereum-classic": "ethereum-classic",
    zcash: "zcash",
    ravencoin: "ravencoin",
    ergo: "ergo",
    kaspa: "kaspa",
    alephium: "alephium",
    conflux: "conflux-token",
    nexa: "nexacoin",
    monero: "monero",
  },
};

/**
 * Tickers known to belong to a *different* coin than a naive guess would suggest.
 * Used to refuse user overrides that are almost certainly mistakes.
 */
const KNOWN_COLLISIONS: Record<string, Record<string, string>> = {
  coinbase: { PRL: "perle" },
};

export function exchangeSymbol(
  exchange: string,
  coin: CoinId,
  quote = "USD",
  overrides?: Record<CoinId, string>,
): string | null {
  const base = overrides?.[coin] ?? BASES[exchange]?.[coin];
  if (!base) return null;
  const collision = KNOWN_COLLISIONS[exchange]?.[base.toUpperCase()];
  if (collision && collision !== coin) {
    throw new Error(
      `${exchange} ticker "${base}" is ${collision}, not ${coin}. Check the symbol override for ${coin}.`,
    );
  }
  if (exchange === "coingecko") return `${base}:${quote.toLowerCase()}`;
  return `${base}-${quote}`.toUpperCase();
}

export function knownCoins(exchange: string): CoinId[] {
  return Object.keys(BASES[exchange] ?? {});
}
