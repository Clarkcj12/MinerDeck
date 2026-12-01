# Changelog

All notable changes to MinerDeck are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each release lists **Added**, **Changed**, **Fixed** and **Breaking** changes. Breaking changes
include upgrade steps (for example config migrations).

## [Unreleased]

### Added

- Project scaffold: pnpm workspace, TypeScript strict config, ESLint, Prettier, Vitest, CI.
- `@minerdeck/core`: domain types, adapter interfaces, mining economics, config schema,
  coin ↔ exchange symbol map.
- `@minerdeck/adapters`: KRig and BzMiner miners, Kryptex pool, Coinbase prices (REST and live
  WebSocket), nvidia-smi GPU sensor, ntfy notifications — tested against recorded real responses.
- `docs/ADAPTERS.md`: how to write and test an adapter.
- Payout ETA based on the **confirmed** balance: pending rewards are modelled as maturing
  oldest-first over the pool's maturation time (Kryptex Pearl ≈ 5.4 h), instead of counting
  pending as if it were already payable.
