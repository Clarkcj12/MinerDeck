# Contributing to MinerDeck

Thanks for helping! The most valuable contributions are **adapters**: support for another
miner, pool, price source, GPU sensor or notifier. See [docs/ADAPTERS.md](docs/ADAPTERS.md).

## Setup

- Node **26** (see `.node-version`; with fnm: `fnm use`) and pnpm.
- `pnpm install`, then `pnpm test`, `pnpm typecheck`, `pnpm lint`.

## Ground rules

- TypeScript strict mode; no `any` without a comment explaining why.
- Every adapter ships with **recorded fixtures** of real responses and tests that parse them.
  Remove wallet addresses, API keys, IPs and hostnames from fixtures.
- Never add code that downloads or runs miner binaries automatically, sends telemetry, or
  executes arbitrary commands from the API. See [SECURITY.md](SECURITY.md).
- Keep pull requests focused; add a line under **Unreleased** in `CHANGELOG.md`.
- Versioning is SemVer. Config changes that break existing configs are a MAJOR change and need
  a migration.
