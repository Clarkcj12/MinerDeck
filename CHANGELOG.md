# Changelog

All notable changes to MinerDeck are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each release lists **Added**, **Changed**, **Fixed** and **Breaking** changes. Breaking changes
include upgrade steps (for example config migrations).

## [Unreleased]

### Added

- Project scaffold: pnpm workspace, TypeScript strict config, ESLint, Prettier, Vitest, CI, and release workflow (`SHA256SUMS.txt` archives for Windows & Linux).
- `@minerdeck/core`: domain types, adapter interfaces, mining economics, Zod config schema (`minerdeck.schema.json` generator), thermal & break-even guard schemas, and explicit coin ↔ exchange symbol map.
- `@minerdeck/adapters`: KRig and BzMiner miners, Kryptex pool (with early-stop payout pagination), Coinbase prices (REST and live WebSocket), `nvidia-smi` GPU sensor, and `ntfy` notifications — tested against recorded real responses.
- `@minerdeck/daemon`:
  - Pure-Node HTTP + SSE dashboard server with localhost CSRF/Origin/Host protection and opt-in remote access (CIDR allowlist, scrypt password hashing, `HttpOnly; SameSite=Strict` sessions, login rate limiting).
  - Pure-Node self-signed ECDSA P-256 certificate generator and SHA-256 fingerprint-pinned HTTPS agent server & poller.
  - Persistent SQLite ledger (`node:sqlite`, WAL mode) with duration-weighted charts, 90-day hourly sample rollup, missing-price backfill, Realized Net P&L (with winter heating credit), overlapping-window pool check, audit trail, tax CSV export, and `importMinedash()` migration.
  - Process manager, Watchdog with timed Pause/Resume, thermal protection fallback/shutdown, break-even auto-stop with hysteresis auto-resume, and heating-aware profit Autotune.
  - Zero-hardware `--demo` mode, first-run localhost Setup Server, and CLI (`minerdeck`, `agent`, `set-password`, `import-minedash`, `schema`).
- `@minerdeck/web`: React 19 + Vite live dashboard UI with high-DPI Canvas charts (shared-Y history, gap breaking, hover tooltips), first-run Setup Wizard, remote Login view, Pause/Auto-tune/Agent controls, Audit Log, and Ledger.
- Alerts: the `alerts` settings now work. GPU temperature, hashrate drop, rig offline and 24 h price move are checked for this PC, paired agents and pool-only workers; active alerts show in the dashboard's Alerts panel and are sent (with a "recovered" follow-up) through the configured notifiers, at most once per alert every 30 min. Stopped, paused or tuning machines are skipped. Agents now report `userStopped`.

### Fixed

- Polls of this PC's miner, the pool, the REST price and each agent no longer overlap, so a slow older result can't overwrite a newer one (or be stamped as current). After pairing or a settings change, agents are polled again with the new address and key instead of reusing a poll already in progress.
- Failed notifications are written to the event log instead of being dropped silently.
- Temperature unit setting (`tempUnit`: `"C"` or `"F"`, default `"C"`; the setup wizard suggests °F for US browsers). Temperatures are still stored and compared in °C; the dashboard, settings inputs and thermal notifications show the chosen unit in whole degrees.
- Prometheus `GET /metrics` endpoint (text format 0.0.4, no new dependencies): per-machine and per-GPU hashrate, power, temperature (°C), clocks and utilization; miner share counters; pool network, balance and payout; coin price; per-machine and fleet economics; active alerts and daemon state; `minerdeck_build_info`. Localhost scrapes need no token; remote scrapes need remote access plus a bearer token from the new `minerdeck metrics-token` command (stored as SHA-256).
- `helper-win`: zero-dependency Rust Windows helper (`minerdeck-ctrlc`) supporting `launch`, graceful `stop`, and fast Win32 `list` via `CreateToolhelp32Snapshot`.
- `docs/ADAPTERS.md`: how to write and test an adapter.
