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
- **Settings are local-only.** A remote session can view the dashboard and use the controls
  (start/stop/pause/tune configured profiles), but `PUT /api/config` is refused unless the request
  comes from the machine itself. The config holds miner paths and arguments, remote-access rules
  and agent keys, so remote edits would make the dashboard password equivalent to running code
  on the PC.
- **Remote access is plain HTTP.** Over Tailscale the traffic is encrypted by WireGuard. On a
  plain LAN the password and session cookie cross the network unencrypted: only enable LAN
  ranges on a network you trust.
- **Never put a reverse proxy on the same PC.** Anything connecting from `127.0.0.1`/`::1` is
  treated as local: no password, and full settings access. A proxy on the same machine (nginx,
  Caddy, `tailscale serve`, a tunnel client) would hand that to everyone who reaches the proxy.
- **Metrics** (`GET /metrics`, for Prometheus) are read-only. Localhost needs no token. A remote
  client must be inside the remote-access allowlist and send either a dashboard session or the
  bearer token from `minerdeck metrics-token` (32 random bytes; only its SHA-256 is stored in
  `secrets.json`). Metrics never include wallet addresses, keys or free-text error messages, but
  they do reveal machine names, GPU models, hashrate and earnings, so treat the token like a
  read-only password. Like remote access, it is plain HTTP: prefer Tailscale.
- **Agents** (other rigs) always talk over HTTPS with a pinned self-signed certificate and a
  per-agent key.
- **Pairing** (`irm http://…/p/CODE | iex`) runs a temporary single-use server for 10 minutes,
  reachable only from private and Tailscale ranges, guarded by a random 8-character code (5 wrong
  codes block that address; 25 in total cancel pairing). It is plain HTTP, so it is only as
  trustworthy as the network: **use the Tailscale command when you can.** On a LAN, anyone able
  to intercept traffic during those 10 minutes could alter the script or the certificate
  fingerprint it reports back. The script checks the SHA-256 of the files it downloads, which
  catches corruption but not an attacker who can also rewrite the script. The desktop log shows
  the start of the paired certificate's fingerprint, which you can compare with the rig's output.
- The API can only start **profiles defined in the config**, and only localhost can change that
  config. There is no endpoint that runs arbitrary commands or passes arbitrary arguments.
- Every control action is written to an audit log.
- Notifications never contain wallet addresses or keys.
- MinerDeck never downloads miner binaries and sends no telemetry.

## Antivirus

Tools that manage miners are often flagged by antivirus software. Verify downloads against the
SHA-256 checksums published with each release.

## Reporting a vulnerability

Please report security issues privately via GitHub's "Report a vulnerability" (Security tab)
rather than a public issue.
