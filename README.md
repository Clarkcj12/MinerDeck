# MinerDeck

Self-hosted dashboard and control plane for crypto miners: live profit after electricity,
watchdog restarts, phone alerts, payout ledger with tax export, and one place to control
every rig — for any miner, pool and coin through plugins.

> **Status: design phase.** See [docs/DESIGN.md](docs/DESIGN.md). Nothing to install yet.

## Planned for v0.1

- KRig and bzminer adapters, Kryptex pool, Coinbase live prices (WebSocket), NVIDIA sensors
- Real profit per machine: revenue − power × your tariff, with break-even price
- Watchdog: auto-start at boot, restart dead/stalled miners, alert when it gives up
- Graceful miner switching with per-profile clock settings and profit-based auto-tuning
- Agents for multi-machine farms; access from your phone over Tailscale
- Payout ledger valued at receipt price, CSV export for taxes
- Phone notifications via ntfy (Discord/Telegram next)
- Single executable for Windows and Linux — no runtime to install
