/**
 * CoinGecko public REST price adapter (no account required).
 * Useful for coins not listed on Coinbase.
 * Symbol format: "<coingecko-id>:<vs-currency>", e.g. "ravencoin:usd".
 */
import { z } from "zod";
import { exchangeSymbol, type PriceAdapter } from "@minerdeck/core";
import { expectShape } from "../util.js";

const API = "https://api.coingecko.com/api/v3";

const SimplePrice = z.record(z.string(), z.record(z.string(), z.number().nullable()));
const MarketChart = z.object({ prices: z.array(z.tuple([z.number(), z.number()])) });

function splitSymbol(symbol: string): { id: string; vs: string } {
  const [id, vs] = symbol.split(":");
  if (!id || !vs) throw new Error(`invalid CoinGecko symbol "${symbol}" (expected "id:vs")`);
  return { id, vs: vs.toLowerCase() };
}

export function createCoinGecko(overrides?: Record<string, string>): PriceAdapter {
  return {
    id: "coingecko",
    displayName: "CoinGecko",
    symbol: (coin, quote) => exchangeSymbol("coingecko", coin, quote, overrides),

    async spot(symbol, http) {
      const { id, vs } = splitSymbol(symbol);
      const raw = expectShape(
        SimplePrice,
        await http(
          `${API}/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=${encodeURIComponent(vs)}&include_24hr_change=true`,
        ),
        "CoinGecko simple price",
      );
      const entry = raw[id];
      const price = entry?.[vs];
      if (typeof price !== "number" || !Number.isFinite(price)) {
        throw new Error(`CoinGecko returned no ${vs} price for ${id}`);
      }
      const chg = entry?.[`${vs}_24h_change`];
      return {
        symbol,
        price,
        change24h: typeof chg === "number" && Number.isFinite(chg) ? chg / 100 : null,
        at: new Date(),
        source: "coingecko",
      };
    },

    async closeAt(symbol, at, http) {
      const { id, vs } = splitSymbol(symbol);
      const atSec = Math.floor(at.getTime() / 1000);
      const from = atSec - 48 * 3600;
      const to = atSec + 3600;
      const raw = expectShape(
        MarketChart,
        await http(
          `${API}/coins/${encodeURIComponent(id)}/market_chart/range?vs_currency=${encodeURIComponent(vs)}&from=${from}&to=${to}`,
        ),
        "CoinGecko market chart",
      );
      const targetMs = at.getTime();
      const before = raw.prices.filter((p) => p[0] <= targetMs).sort((a, b) => b[0] - a[0]);
      return before[0]?.[1] ?? null;
    },
  };
}

export const coingecko = createCoinGecko();
