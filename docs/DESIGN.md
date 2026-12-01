# MinerDeck — Design

Status: **draft for review** · Target: v0.1.0

MinerDeck is a self-hosted dashboard and control plane for GPU/CPU crypto mining. One
download per platform, no account, no cloud. It watches your miners, pools, prices and power,
tells you what you actually earn after electricity, restarts what breaks, and pings your phone.

It grew out of a working single-user Python tool (KRig + bzminer on Kryptex, mining Pearl).
MinerDeck generalises that to any miner, pool, coin and price source through plugins.

---

## 1. Goals

1. **True profit, live.** Revenue from pool/network data × live price − power × your tariff
   (± winter heat offset). Per machine and per farm. Break-even price per machine.
2. **Keep rigs earning.** Auto-start at boot, watchdog restarts (dead process, zero hashrate,
   no accepted shares), restart caps, alerts when it gives up.
3. **Control.** Switch miner profiles (miner + pool + clocks) per machine, gracefully, from
   desktop or phone. Profit-driven auto-tuning of clock locks.
4. **Farm view.** Any number of machines via lightweight agents (same binary, agent mode).
5. **Records.** Persistent history, payout ledger valued at receipt price, tax CSV export.
6. **Extensible.** Adding a miner/pool/price feed/notifier = one small adapter file + tests.
7. **Easy to install.** Single executable for Windows x64, Linux x64/arm64 (HiveOS/Ubuntu rigs).
   No Node, Python or database to install.

## 2. Non-goals (v0.x)

- Not a miner. MinerDeck launches and talks to existing miners; it never ships mining code.
- No hosted service, accounts or telemetry. Nothing leaves the machine except calls to the
  pools/price feeds/notifiers the user configures.
- No automatic downloading of miner binaries (antivirus and supply-chain risk). Users point
  MinerDeck at miners they installed. Optional later: verified downloads with pinned SHA-256.
- No profit-switching between coins in v0.1 (the data model allows it later).
- No wallet custody, trading or selling.

## 3. Architecture

```
┌──────────────── machine A (dashboard) ────────────────┐       ┌──── machine B ────┐
│  minerdeck (daemon)                                   │       │ minerdeck --agent │
│  ├─ HTTP + WebSocket API (Fastify)  ◄── browser/phone │◄─────►│  local collectors │
│  ├─ serves Web UI (React, prebuilt static files)      │ HTTPS │  process control  │
│  ├─ collectors: miners · GPU sensors · pools · prices │ /WS   │  watchdog         │
│  ├─ economics engine                                  │       └───────────────────┘
│  ├─ process manager + watchdog + autotune             │
│  ├─ ledger (node:sqlite)                              │
│  └─ notifier                                          │
└───────────────────────────────────────────────────────┘
```

- **One binary, two modes.** `minerdeck` (dashboard + local collectors) and
  `minerdeck agent` (collectors + control only, no UI). A dashboard machine is also an agent
  for itself; "local" is just an agent reached in-process.
- **Live updates** over WebSocket: the daemon pushes state diffs; price ticks push immediately.
- **Everything is a plugin** behind typed interfaces (§5). The core never knows KRig exists.

## 4. Repository layout (pnpm workspace)

```
packages/
  core/        types, adapter interfaces, economics, config schema (zod), pure logic + tests
  daemon/      Fastify server, scheduler, process manager, watchdog, ledger, notifier, agent mode
  web/         React + Vite UI (static build, embedded into the daemon binary)
  adapters/    built-in adapters, one folder each:
               miners/{krig,bzminer,lolminer,trex,rigel,srbminer,xmrig}
               pools/{kryptex,herominers,2miners,moneroocean}
               prices/{coinbase,kraken,coingecko}
               sensors/{nvidia-smi,rocm-smi,miner-reported}
               notifiers/{ntfy,discord,telegram,webhook}
  helper-win/  tiny Windows helper for graceful Ctrl+C to a console process (see §8)
docs/          DESIGN.md, ADAPTERS.md (how to write one), SECURITY.md
```

Language: **TypeScript** everywhere, strict mode. Runtime: **Node 26 LTS** (`engines: >=26`;
built-in `node:sqlite`, `fetch`, `WebSocket`, test runner, single-executable apps). Users
never install Node — releases are self-contained executables.

## 5. Plugin interfaces (sketch)

```ts
interface MinerAdapter {
  id: "krig" | "bzminer" | string;
  displayName: string;
  /** Read live stats from the running miner (HTTP API preferred, log tail as fallback). */
  read(ctx: MinerContext): Promise<MinerStats | null>;
  /** Build the command line for a profile; MinerDeck spawns and owns the process. */
  launch(profile: MinerProfile): LaunchSpec; // exe, args, cwd, env, apiPort
  /** How this miner shuts down cleanly and restores clocks. */
  stop: "ctrl-c" | "sigint" | { http: string };
  devFee(pool: PoolRef): number; // e.g. KRig: 0 on Kryptex, 0.03 elsewhere
  capabilities: { clockLocks?: boolean; coreOffset?: boolean; memLock?: boolean; powerLimit?: boolean };
}

interface PoolAdapter {
  id: string;
  coins: CoinId[];
  network(coin: CoinId): Promise<NetworkStats>; // net hashrate, block time/reward, pool fee
  account(coin: CoinId, wallet: string): Promise<AccountStats>; // balance, threshold
  workers(coin: CoinId, wallet: string): Promise<WorkerStats[]>;
  payouts(coin: CoinId, wallet: string, since?: Date): Promise<Payout[]>;
}

interface PriceAdapter {
  id: string;
  /** Exchange symbol mapping is explicit: Coinbase PEARL-USD ≠ PRL-USD (a different coin). */
  symbol(coin: CoinId, quote: "USD" | string): string | null;
  spot(symbol: string): Promise<Quote>;
  stream?(symbol: string, onTick: (q: Quote) => void): Unsubscribe; // WebSocket where available
  closeAt(symbol: string, at: Date): Promise<number | null>; // ledger valuation
}

interface GpuSensor {
  read(): Promise<GpuReading[]>;
} // watts, temp, clocks, util per GPU
interface Notifier {
  send(n: Notification): Promise<void>;
}
```

Adapters are pure TypeScript modules registered at build time (v0.x). Third-party runtime
plugins come later, once the interfaces are stable (§12).

## 6. Economics

- Expected coin/day for a machine: `H / H_net × (86400 / t_block) × R_block × (1 − f_pool) × (1 − f_dev)`.
  Network values come from the pool adapter (or a coin adapter later).
- Power cost: measured watts × 24 h × tariff. Tariff supports flat rate now; time-of-use later.
- Heat offset: optional `heating.offsetFraction` for chosen months (heat pump ≈ 0.3–0.4,
  resistance ≈ 1.0).
- Break-even price per machine = power cost / coin per day.
- **Attribution rule:** earnings are computed per worker from that worker's own hashrate, never
  by splitting account totals (a lesson from the prototype).

## 7. Config

- One `minerdeck.json` (JSON Schema published for editor autocomplete), validated with zod,
  with a clear error on startup. Secrets (agent keys, notifier tokens) in `secrets.json`
  with restricted file permissions; never in logs or the API.
- First run: a setup page (wallet, pool, miner path, tariff) writes the config. Nothing
  user-specific ships in the repo.
- Profiles: `{ miner, pool, wallet, worker, devices, clocks: { coreLock, coreOffset, memLock, powerLimit }, args }`.

## 8. Process control (the hard part)

- MinerDeck spawns miners **without a visible window** (Windows) and keeps the handle.
  Stop = graceful first (miner restores its own clocks), force-kill after a timeout, then a
  time-limited clock reset (`nvidia-smi -rgc/-rmc`). Never run a miner's own reset command
  without a timeout (the prototype hung on one).
- Windows graceful stop: Node can't send Ctrl+C to another console. A ~50-line helper
  (`helper-win`, C# or Rust, signed) does `AttachConsole(pid)` + `GenerateConsoleCtrlEvent`.
  Miners must be launched with Ctrl+C **enabled** (not `CREATE_NEW_PROCESS_GROUP`).
  Linux: `SIGINT` to the process group.
- Clock changes need admin/root. MinerDeck runs unprivileged by default; overclock features
  require running elevated (or a small privileged service later) and say so in the UI.
- Watchdog: no process / zero hashrate / no accepted share for N minutes → restart, max K per
  hour, then alert and stop trying. A user "Stop" pauses the watchdog until they start again.
- Autotune: sweep clock locks, measure each for a fixed window, score by **profit/day** at
  the current price and tariff (not raw efficiency), save the winner as a profile.

## 9. Security model

The daemon can start processes and change GPU clocks, so it is treated as privileged.

- **Bind 127.0.0.1 by default, no password in that mode.** On localhost the realistic threats
  are malicious websites (handled by CSRF token + `Origin` check + `Host` allowlist on every
  state change) and local malware (which a password would not stop).
- **Remote access is opt-in**, VPN-agnostic, with a CIDR allowlist (presets: Tailscale
  `100.64.0.0/10`, WireGuard, LAN; or custom). Enabling it **requires setting a password**
  (scrypt hash) → session cookie (HttpOnly, SameSite=Strict), plus the same CSRF/Origin/Host checks.
- API can only start **configured profiles**; there is no endpoint that runs arbitrary
  commands or arbitrary arguments.
- Agents: each agent gets its own key; requests are authenticated with it over HTTPS (self-
  signed cert with fingerprint pinning, or plain HTTP only inside Tailscale/WireGuard).
- Audit log of every control action (who, what, when).
- Notifications never include wallet addresses or keys; ntfy topics are random.
- Supply chain: lockfile, pinned CI actions, reproducible builds, SHA-256 checksums and
  signatures for releases. Expect antivirus flags (it manages miners); document how to verify.

## 10. Packaging & releases

- `pnpm build` → web static assets embedded → Node SEA executables:
  `minerdeck-win-x64.exe`, `minerdeck-linux-x64`, `minerdeck-linux-arm64`.
- Windows: optional "start at login" (Task Scheduler) from the UI. Linux: systemd unit.
- Semantic Versioning, `CHANGELOG.md` (Added / Changed / Fixed / Breaking), tags `vX.Y.Z`.
  Config schema changes that break old configs are MAJOR (with a migration).

## 11. Milestones

| Version | Scope                                                                                                                                              |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0.1** | Parity with the prototype: KRig + bzminer, Kryptex, Coinbase (WS) price, nvidia-smi, ntfy, watchdog, profiles, ledger + CSV, agents, Windows build |
| 0.2     | Linux builds + systemd, lolMiner, T-Rex, Rigel, SRBMiner, XMRig, rocm-smi, HeroMiners, 2Miners, Discord/Telegram                                   |
| 0.3     | Generic autotune, farm-wide views, time-of-use tariffs, setup wizard polish                                                                        |
| 0.4+    | Profit switching between coins, runtime third-party plugins, HiveOS integration                                                                    |

## 12. Decisions

1. **License:** MIT.
2. **GitHub home:** the maintainer's personal account (`<user>/minerdeck`); can move to an org later.
3. **Windows graceful-stop helper:** Rust.
4. **Auth:** no password while bound to 127.0.0.1 (CSRF/Origin/Host checks still enforced);
   password required as soon as remote access is enabled.
5. **Agent transport:** always HTTPS with a pinned self-signed certificate and a per-agent key.
