# Security

MinerDeck starts processes and can change GPU clocks, so it is treated as privileged software.

## Model

- **Local by default.** The dashboard listens on `127.0.0.1` only. In this mode there is no
  password, but every state-changing request must carry the page's CSRF token, a matching
  `Origin` header, and an allowed `Host` header. This blocks malicious websites (CSRF) and DNS
  rebinding.
- **Remote access is opt-in** (phone, another PC) and limited to an address allowlist —
  presets for Tailscale (`100.64.0.0/10`), WireGuard and LAN ranges, or custom CIDRs. Enabling it
  **requires a password** (scrypt-hashed; HttpOnly, SameSite=Strict session cookie).
- **Agents** (other rigs) always talk over HTTPS with a pinned self-signed certificate and a
  per-agent key.
- The API can only start **profiles defined in the config**. There is no endpoint that runs
  arbitrary commands or passes arbitrary arguments.
- Every control action is written to an audit log.
- Notifications never contain wallet addresses or keys.
- MinerDeck never downloads miner binaries and sends no telemetry.

## Antivirus

Tools that manage miners are often flagged by antivirus software. Verify downloads against the
SHA-256 checksums published with each release.

## Reporting a vulnerability

Please report security issues privately via GitHub's "Report a vulnerability" (Security tab)
rather than a public issue.
