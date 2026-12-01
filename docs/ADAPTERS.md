# Writing an adapter

Adapters teach MinerDeck about one miner, pool, price source, GPU sensor or notifier. They
live in `packages/adapters/src/<kind>/<id>.ts` and implement an interface from
`@minerdeck/core` (`packages/core/src/adapters.ts`).

## Rules

1. **Units:** hashrate in **H/s**, power in watts, dates as `Date`. Convert miner units with
   `parseHashrate()`.
2. **No side effects of your own.** Use the injected `http` (an `HttpGet`), `readTail`, `exec`
   or `post` functions. Never spawn processes, open sockets or read files directly — the
   daemon owns timeouts, retries and process lifetimes, and tests replace these functions.
3. **Validate every external payload** with a zod schema via `expectShape()`. A changed API
   must fail with a clear message, never produce wrong numbers.
4. **Be explicit about symbols and coins.** Map coin ids to tickers in a table; return `null`
   or throw for coins you don't know. Never guess a ticker (Coinbase `PRL` is Perle, not Pearl).
5. **Dev fees** must be accurate per pool — check the miner's own `--help` or docs and cite it
   in a comment.
6. **Graceful stop:** declare how the miner stops cleanly (`"ctrl-c"` / `"sigint"`) so it
   restores clock settings itself. Never call a miner's own "reset" command from code.

## Tests and fixtures

- Record real responses into `packages/adapters/test/fixtures/` (`curl … > name.json`).
- **Sanitise them:** replace wallet addresses with `prl1EXAMPLEWALLET…`-style placeholders and
  remove hostnames, IPs, API keys and worker names that identify you.
- Write tests that parse the fixtures (see `packages/adapters/test/adapters.test.ts`), plus the
  failure cases: miner not running, stale log, unknown coin, malformed payload.

## Registering

Export the adapter from `packages/adapters/src/index.ts` and add it to the `miners` / `pools`
registry so configs can reference it by `id`. Add a line to `CHANGELOG.md` under **Unreleased**.
