# MinerDeck

Self-hosted dashboard and control plane for crypto miners: live profit after electricity,
watchdog restarts, thermal & break-even guards, phone alerts, payout ledger with tax CSV export,
and one place to control every rig — extensible to any miner, pool, price feed, and notifier
through typed TypeScript adapters.

No account, no cloud, no telemetry, and no miner binaries bundled.

## Features (v0.1)

- **Real profit, live:** revenue from pool/network stats × live exchange price − measured power × your tariff (plus optional winter heating offset) and per-machine break-even price.
- **Built-in adapters:** KRig & BzMiner, Kryptex pool, Coinbase live WebSocket + REST prices (with explicit coin ↔ exchange mapping), `nvidia-smi` GPU sensors, and `ntfy` phone alerts.
- **Keep rigs earning:** watchdog auto-start & stall restarts (hourly cap + alert on give-up), timed Pause/Resume, thermal protection fallback/shutdown, and optional break-even auto-stop with hysteresis auto-resume.
- **Graceful miner switching & auto-tune:** clean Ctrl+C / SIGINT shutdown so miners restore their own GPU clocks (via a zero-dep Rust Windows helper `minerdeck-ctrlc`), plus profit-based clock-lock auto-tuning.
- **Multi-rig agents & remote access:** pinned-certificate HTTPS agents (`minerdeck agent`) with per-agent keys, and opt-in remote dashboard access (Tailscale / WireGuard / LAN CIDR allowlist + scrypt password + `HttpOnly; SameSite=Strict` sessions + CSRF/Origin/Host guards).
- **Prometheus `/metrics`:** zero-dependency scrape endpoint (hashrate, power, temperatures, shares, pool balance, price, profit and alerts per machine and GPU) for farms that already run Prometheus/Grafana. See [Prometheus](#prometheus).
- **Persistent SQLite ledger (`node:sqlite`):** per-minute samples (auto-rolled up hourly after 90 days), payouts valued at receipt price (with automatic missing-price backfill), Realized Net P&L, overlapping-window pool check, control audit log, and tax CSV export.

## Quickstart

### Try demo mode (no GPU, miner, or wallet required)

```bash
pnpm install
pnpm build
pnpm dev
```

Open `http://127.0.0.1:8420/` to explore a simulated RTX 5070 + laptop agent with live price ticks, charts, pause/resume controls, audit log, and ledger.

### Run on your own rig

```bash
pnpm build
node packages/daemon/dist/cli.js
```

On first run, open `http://127.0.0.1:8420/` to complete the **Setup Wizard** (writes `minerdeck.json` and optional `ntfy` topic in `secrets.json`).

### Useful CLI commands

```bash
minerdeck                                   # dashboard + local collectors + watchdog
minerdeck --demo [--port 8420]              # zero-hardware demo mode
minerdeck agent [--port 8421]               # remote rig agent (pinned HTTPS)
minerdeck set-password                      # set scrypt password for remote access
minerdeck metrics-token                     # bearer token for a remote Prometheus
minerdeck import-minedash <minedash.db>     # import history & payouts from MineDash
minerdeck schema                            # print minerdeck.json JSON Schema
```

### Prometheus

`GET /metrics` serves the Prometheus text format. From the PC running MinerDeck no token is needed:

```yaml
scrape_configs:
  - job_name: minerdeck
    static_configs:
      - targets: ["127.0.0.1:8420"]
```

To scrape from another machine, enable remote access with that machine's address in the
allowlist, run `minerdeck metrics-token`, restart MinerDeck, and add the printed `authorization`
block to the job. Temperatures are always in °C (`_celsius`), whatever the dashboard shows;
money is in your configured currency, named by the `currency` label. Values MinerDeck doesn't
know (no price, pool unreachable, power on pool-only workers) are left out rather than reported
as 0, and `minerdeck_machine_up` is 0 for a configured rig that has stopped reporting.

## Development & Contributing

See [docs/DESIGN.md](docs/DESIGN.md), [docs/ADAPTERS.md](docs/ADAPTERS.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md).

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
```

## Security & Antivirus Note

Tools that launch and monitor miners are frequently flagged by antivirus software. Release archives include `SHA256SUMS.txt` so every download can be verified. See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability reporting instructions.
