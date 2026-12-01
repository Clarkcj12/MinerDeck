/**
 * Coinbase Exchange public market data (no account). REST for spot/history, WebSocket
 * "ticker" + "heartbeat" channels for every trade in real time.
 */
import { z } from "zod";
import { exchangeSymbol, type PriceAdapter, type PriceStream, type Quote } from "@minerdeck/core";
import { expectShape, num } from "../util.js";

const REST = "https://api.exchange.coinbase.com";
const WS_URL = "wss://ws-feed.exchange.coinbase.com";

const Ticker = z.object({ price: z.string(), bid: z.string().optional(), ask: z.string().optional() });
const Stats = z.object({ open: z.string() });
const Candles = z.array(z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]));
const WsTicker = z.object({
  type: z.literal("ticker"),
  product_id: z.string(),
  price: z.string(),
  best_bid: z.string().optional(),
  best_ask: z.string().optional(),
  open_24h: z.string().optional(),
  time: z.string().optional(),
});

/** Minimal WebSocket surface (the global WebSocket in Node ≥ 22 satisfies it; tests pass a fake). */
export interface WsLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (ev: { data?: unknown }) => void): void;
}
export type WsFactory = (url: string) => WsLike;

const change = (price: number, open: number | null) => (open && open > 0 ? price / open - 1 : null);

export function createCoinbase(
  wsFactory: WsFactory = (u) => new WebSocket(u) as unknown as WsLike,
  overrides?: Record<string, string>,
): PriceAdapter {
  return {
    id: "coinbase",
    displayName: "Coinbase",
    symbol: (coin, quote) => exchangeSymbol("coinbase", coin, quote, overrides),

    async spot(symbol, http) {
      const [t, s] = await Promise.all([
        http(`${REST}/products/${symbol}/ticker`),
        http(`${REST}/products/${symbol}/stats`),
      ]);
      const tk = expectShape(Ticker, t, "Coinbase ticker");
      const st = expectShape(Stats, s, "Coinbase stats");
      const price = num(tk.price);
      return {
        symbol,
        price,
        ...(tk.bid ? { bid: num(tk.bid) } : {}),
        ...(tk.ask ? { ask: num(tk.ask) } : {}),
        change24h: change(price, num(st.open)),
        at: new Date(),
        source: "coinbase",
      };
    },

    stream(symbol, onQuote, onAlive, onError): PriceStream {
      const ws = wsFactory(WS_URL);
      let closed = false;
      ws.addEventListener("open", () =>
        ws.send(
          JSON.stringify({ type: "subscribe", product_ids: [symbol], channels: ["ticker", "heartbeat"] }),
        ),
      );
      ws.addEventListener("message", (ev) => {
        onAlive();
        let msg: unknown;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        const r = WsTicker.safeParse(msg);
        if (!r.success || r.data.product_id !== symbol) return;
        const price = num(r.data.price);
        const q: Quote = {
          symbol,
          price,
          ...(r.data.best_bid ? { bid: num(r.data.best_bid) } : {}),
          ...(r.data.best_ask ? { ask: num(r.data.best_ask) } : {}),
          change24h: change(price, r.data.open_24h ? num(r.data.open_24h) : null),
          at: r.data.time ? new Date(r.data.time) : new Date(),
          source: "coinbase-live",
        };
        onQuote(q);
      });
      ws.addEventListener("error", (e) => onError(e));
      ws.addEventListener("close", () => {
        if (!closed) onError(new Error("Coinbase WebSocket closed"));
      });
      return {
        close() {
          closed = true;
          ws.close();
        },
      };
    },

    async closeAt(symbol, at, http) {
      // Thin markets can have no trade in the payout hour: fetch 48 h back and take the last
      // hourly close at or before it.
      const hour = Math.floor(at.getTime() / 3_600_000) * 3600;
      const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const c = expectShape(
        Candles,
        await http(
          `${REST}/products/${symbol}/candles?granularity=3600&start=${iso(hour - 48 * 3600)}&end=${iso(hour + 3600)}`,
        ),
        "Coinbase candles",
      );
      const before = c.filter((row) => row[0] <= hour).sort((a, b) => b[0] - a[0]);
      return before[0]?.[4] ?? null;
    },
  };
}

export const coinbase = createCoinbase();
