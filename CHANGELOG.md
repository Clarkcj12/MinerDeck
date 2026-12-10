# Changelog

All notable changes to MinerDeck are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each release lists **Added**, **Changed**, **Fixed** and **Breaking** changes. Breaking changes
include upgrade steps (for example config migrations).

## [Unreleased]

## [0.2.0] - 2026-12-10

### Added

- Standalone Single Executable Application (SEA) release packaging via Node.js 26 `node --build-sea`: emits self-contained `minerdeck.exe` (Windows, with `minerdeck-ctrlc.exe` side-by-side) and `minerdeck` (Linux) binaries with the React web UI embedded inside via `node:sea` — zero Node.js installation required for dashboards, agents, service installation, or 1-command rig pairing.

## [0.1.0] - 2026-12-08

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
- Alerts: the `alerts` settings now work. GPU temperature, hashrate drop, rig offline and 24 h price move are checked for this PC, paired agents and pool-only workers; active alerts show in the dashboard's Alerts panel and are sent (with a "recovered" follow-up) through the configured notifiers, at most once per alert every 30 min. Stopped, paused or tuning machines are skipped. Agents now report `userStopped`. Includes `POST /api/alerts/test` test notifications.
- Temperature unit setting (`tempUnit`: `"C"` or `"F"`, default `"C"`; the setup wizard suggests °F for US browsers). Temperatures are still stored and compared in °C; the dashboard, settings inputs and thermal notifications show the chosen unit in whole degrees.
- Prometheus `GET /metrics` endpoint (text format 0.0.4, no new dependencies): per-machine and per-GPU hashrate, power, temperature (°C), clocks and utilization; miner share counters; pool network, balance and payout; coin price; per-machine and fleet economics; active alerts and daemon state; `minerdeck_build_info`. Localhost scrapes need no token; remote scrapes need remote access plus a bearer token from the new `minerdeck metrics-token` command (stored as SHA-256).
- `helper-win`: zero-dependency Rust Windows helper (`minerdeck-ctrlc`) supporting `launch`, graceful `stop`, and fast Win32 `list` via `CreateToolhelp32Snapshot`.
- `docs/ADAPTERS.md`: how to write and test an adapter.
- Time-of-Use (TOU) electricity tariff windows (`electricity.tou`) and scheduled quiet/peak mining rules (`machine.schedules`).
- Additional built-in adapters: `lolminer` and `rigel` miners, `twominers` pool, `coingecko` REST prices, `amd-smi` ROCm GPU sensor, NVIDIA fan speed %, and generic/Discord/Slack webhooks + Telegram notifiers.
- Multi-GPU UI breakdown, currency-aware fiat formatting, History chart metric switcher (Hashrate / Power / Est. Profit), cancellable multi-parameter Autotune (24-combo cap), Fleet pause/resume controls, Koinly & CoinTracker tax CSV formats, streamed SQLite hot backup (`GET /api/backup/ledger.db`), Linux 1-command pairing (`/sh/<code>`), and native service installer (`minerdeck install-service` / `uninstall-service`).
- Smart-plug / PDU wall-power adapters (`shelly-gen1`, `shelly-gen2`, `tasmota`) measuring true AC power draw with opt-in 5-second hard power-cycle (`POST /api/control { action: "power-cycle" }`).
- Extended GPU health alerts: VRAM/memory junction temperature (`maxMemTempC`), stalled-fan detector (`minFanPct`), high rejected share rate (`maxRejectedPct`), efficiency (H/W) degradation (`efficiencyDropPct`), and optional dead-man switch heartbeat (`config.heartbeat`).
- Rig groups (`machine.group`, `agents[].group`) with group-scoped fleet controls, versioned agent protocol (`protocolVersion: 1`) with version/uptime/poll-latency/clock-skew diagnostics, interactive **What-If Profitability Simulator & Hardware ROI** panel, **Per-Rig Drill-Down** drawer, installable PWA manifest, in-UI JSON config diff preview, and an adapter conformance test kit.
- OS idle-sleep prevention (`machine.preventSleep`: `"mining"` | `"always"` | `"off"`, default `"mining"`) for both dashboard and remote agent modes: `minerdeck-ctrlc keep-awake` (`SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`, with PowerShell fallback) on Windows, `systemd-inhibit` on Linux, and `caffeinate` on macOS — keeps the system awake while allowing the display to turn off, and releases automatically on stop/pause or process exit.

### Changed

- Switched `nvidia-smi` polling to a persistent streaming `nvidia-smi -l 2` child process with exponential backoff.
- Switched subsequent SSE frames on `/api/events` to incremental `historyPoint` deltas (initial connect still sends full `history`), and refactored `LineChart` to zero-redraw DOM hover crosshairs with `ResizeObserver` and binary search.
- Added keep-alive `PinnedAgentPool` (with per-socket `secureConnect` fingerprint pinning, handshake timeout, and IPv6 bracket handling), SQLite statement caching, transactional batch inserts, single-scan `totals()`, and ETag/gzip static caching.

### Fixed

- Polls of this PC's miner, the pool, the REST price and each agent no longer overlap, so a slow older result can't overwrite a newer one (or be stamped as current). After pairing or a settings change, agents are polled again with the new address and key instead of reusing a poll already in progress.
- Failed notifications are written to the event log instead of being dropped silently.
- Watchdog no longer floods notifications every 2 seconds after reaching `maxRestartsPerHour`.
- Settings drawer now properly clears `autostartProfile` and `thermalProtection.fallbackProfile` (including on profile deletion), and validates known pool/price/miner adapter IDs before saving.
- Live settings updates now propagate to `syncPayouts`, notifiers, and pool/price adapters without restarting the daemon.
- Restricted `POST /api/pair/cancel` to localhost, redacted remote `/api/pair/status` commands, pruned `RateLimiter` buckets, neutralized CSV formula injection, serialized `Store.updateSecrets`, and stopped `rollupOldSamples` from rewriting partial hours.
- Hardened `loadOrCreateAgentCert` to only generate new certificates on `ENOENT` (never silently rotating pinned certs on transient read errors).
