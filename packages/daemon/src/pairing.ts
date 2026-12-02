/**
 * 1-command rig pairing:
 *   Starts a temporary, single-use, 10-minute HTTP server restricted to LAN + Tailscale CIDRs
 *   so a remote rig (e.g. laptop) can download `minerdeck.cjs` + `minerdeck-ctrlc.exe`, run
 *   `minerdeck.cjs agent --init`, and register its HTTPS URL + pinned SHA-256 cert fingerprint
 *   + agentKey back to this dashboard — zero manual file transfers or key copy-pasting.
 */
import { parseConfig, type Config } from "@minerdeck/core";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import path from "node:path";
import { ipInCidrs, isLoopbackIp, normalizeIp, safeEqual } from "./auth.js";
import type { State } from "./state.js";

const PAIR_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fd7a:115c:a1e0::/48",
  "fc00::/7",
];

const FINGERPRINT_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/i;
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
// Unambiguous 32-char alphabet (no 0/O/1/I/L) -> 8 chars = 40 bits (>1 trillion combos)
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function generatePairingCode(): string {
  const bytes = randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[bytes[i]! & 31]!;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

function normalizeCode(raw: string): string {
  return raw.replace(/-/g, "").toUpperCase();
}

export interface PairingStatus {
  active: boolean;
  paired: boolean;
  name: string | null;
  expiresAt: number | null;
  commands: Array<{ label: string; command: string }>;
  pairedUrl: string | null;
}

export interface PairingDeps {
  state: State;
  saveConfig?: (cfg: Config) => Promise<void>;
  updateAgentKeys?: (keys: Record<string, string>) => Promise<void>;
  onPaired?: (name: string, url: string) => void;
  /** Folder holding `minerdeck.cjs` and (on Windows) `minerdeck-ctrlc.exe`. */
  releaseDir?: string;
  ttlMs?: number;
}

export function findReleaseDir(): string | undefined {
  const candidates = [
    path.resolve(import.meta.dirname, "../../../release/minerdeck-win-x64"),
    path.resolve(import.meta.dirname, "../../../../release/minerdeck-win-x64"),
    path.dirname(process.execPath),
    import.meta.dirname,
  ];
  return candidates.find((d) => existsSync(path.join(d, "minerdeck.cjs")));
}

/** Return reachable IPv4 addresses for this host, preferring Tailscale (100.64/10) then LAN. */
export function localAdvertisedHosts(): Array<{ label: string; host: string }> {
  const out: Array<{ label: string; host: string }> = [];
  const seen = new Set<string>();
  const add = (label: string, host: string) => {
    if (!host || seen.has(host)) return;
    seen.add(host);
    out.push({ label, host });
  };
  const ifaces = networkInterfaces();
  const tailscale: string[] = [];
  const lan: string[] = [];
  for (const entries of Object.values(ifaces)) {
    for (const e of entries ?? []) {
      if (e.internal || e.family !== "IPv4") continue;
      if (ipInCidrs(e.address, ["100.64.0.0/10"])) tailscale.push(e.address);
      else if (ipInCidrs(e.address, ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"])) lan.push(e.address);
    }
  }
  for (const ip of tailscale) add(`Tailscale (${ip})`, ip);
  for (const ip of lan) add(`LAN (${ip})`, ip);
  const h = hostname();
  if (h) add(`Hostname (${h})`, h);
  if (!out.length) add("Localhost", "127.0.0.1");
  return out;
}

function sendText(
  res: ServerResponse,
  code: number,
  text: string,
  ctype = "text/plain; charset=utf-8",
): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(code, {
    "Content-Type": ctype,
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJson(req: IncomingMessage, maxBytes = 8192): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("payload too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("invalid json"));
      }
    });
    req.on("error", reject);
  });
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export class PairingManager {
  private server: http.Server | null = null;
  private token: string | null = null;
  private badAttempts = 0;
  private name: string | null = null;
  private expiresAt: number | null = null;
  private expiryTimer: NodeJS.Timeout | null = null;
  private port = 0;
  private paired = false;
  private pairedUrl: string | null = null;

  constructor(private d: PairingDeps) {}

  status(): PairingStatus {
    const active = Boolean(this.server && this.token && this.expiresAt && Date.now() < this.expiresAt);
    const commands =
      active && this.token && this.port
        ? localAdvertisedHosts().map(({ label, host }) => ({
            label,
            command: `irm http://${host}:${this.port}/p/${this.token!.toLowerCase()} | iex`,
          }))
        : [];
    return {
      active,
      paired: this.paired,
      name: this.name,
      expiresAt: active ? this.expiresAt : null,
      commands,
      pairedUrl: this.pairedUrl,
    };
  }

  async start(rawName: string, bindPort = 0): Promise<PairingStatus> {
    const name = rawName.trim();
    if (!NAME_RE.test(name)) {
      throw new Error("rig name must be 1–64 characters: letters, digits, . _ - only");
    }
    const relDir = this.d.releaseDir ?? findReleaseDir();
    if (!relDir || !existsSync(path.join(relDir, "minerdeck.cjs"))) {
      throw new Error(
        "agent bundle (minerdeck.cjs) not found — run `pnpm package:release` on this machine first",
      );
    }

    await this.cancel();
    this.token = generatePairingCode();
    this.badAttempts = 0;
    this.name = name;
    this.paired = false;
    this.pairedUrl = null;
    const ttl = this.d.ttlMs ?? 10 * 60_000;
    this.expiresAt = Date.now() + ttl;

    const srv = http.createServer((req, res) => {
      void this.handle(req, res, relDir);
    });
    this.server = srv;
    this.port = await new Promise<number>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(bindPort, "0.0.0.0", () => {
        srv.off("error", reject);
        resolve((srv.address() as AddressInfo).port);
      });
    });
    this.expiryTimer = setTimeout(() => void this.cancel(), ttl);
    this.d.state.log(
      `pairing started for "${name}" on port ${this.port} (expires in ${Math.round(ttl / 60_000)} min)`,
    );
    return this.status();
  }

  async cancel(): Promise<void> {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    const srv = this.server;
    this.server = null;
    this.token = null;
    this.expiresAt = null;
    this.port = 0;
    if (srv) {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private renderInstallScript(baseUrl: string): string {
    const cfg = this.d.state.config;
    const firstProf = Object.values(cfg.machine.profiles)[0];
    const poolUrl = firstProf?.pool.url ?? "stratum+ssl://prl.kryptex.network:8048";
    const rigName = this.name ?? "rig";
    return [
      "$ErrorActionPreference = 'Stop'",
      `Write-Host '=== MinerDeck 1-Command Rig Pairing (${rigName}) ===' -ForegroundColor Cyan`,
      "if (-not (Get-Command node -ErrorAction SilentlyContinue)) {",
      "  throw 'Node.js is required on this machine (https://nodejs.org/). Install Node.js and re-run.'",
      "}",
      "$dir = Join-Path $env:USERPROFILE 'Mining\\minerdeck'",
      "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
      `Write-Host 'Downloading agent bundle from desktop...'`,
      `Invoke-WebRequest -UseBasicParsing -Uri ${psQuote(`${baseUrl}/files/minerdeck.cjs`)} -OutFile (Join-Path $dir 'minerdeck.cjs')`,
      `try { Invoke-WebRequest -UseBasicParsing -Uri ${psQuote(`${baseUrl}/files/minerdeck-ctrlc.exe`)} -OutFile (Join-Path $dir 'minerdeck-ctrlc.exe') } catch {}`,
      "",
      "# Auto-detect installed miner under %USERPROFILE%\\Mining",
      "$minerAdapter = 'krig'",
      "$exePath = ''",
      "$miningRoot = Join-Path $env:USERPROFILE 'Mining'",
      "if (Test-Path $miningRoot) {",
      "  $k = Get-ChildItem -Path $miningRoot -Filter 'krig-miner.exe' -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 1",
      "  if ($k) { $minerAdapter = 'krig'; $exePath = $k.FullName }",
      "  else {",
      "    $b = Get-ChildItem -Path $miningRoot -Filter 'bzminer.exe' -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 1",
      "    if ($b) { $minerAdapter = 'bzminer'; $exePath = $b.FullName }",
      "  }",
      "}",
      "if (-not $exePath) {",
      "  $exePath = Read-Host 'Full path to krig-miner.exe or bzminer.exe'",
      "  if ($exePath -match 'bzminer') { $minerAdapter = 'bzminer' }",
      "}",
      'Write-Host "Using $minerAdapter at $exePath" -ForegroundColor Green',
      "",
      "# Initialize config, self-signed TLS cert, and agentKey",
      `$initJson = & node (Join-Path $dir 'minerdeck.cjs') agent --init --name ${psQuote(rigName)} --coin ${psQuote(cfg.coin)} --wallet ${psQuote(cfg.wallet)} --pool ${psQuote(cfg.pool.adapter)} --pool-url ${psQuote(poolUrl)} --miner $minerAdapter --exe $exePath --price-per-kwh ${String(cfg.electricity.pricePerKwh)}`,
      "$info = $initJson | ConvertFrom-Json",
      "",
      "# Write convenience launcher (self-elevates for clock locks & auto-tune)",
      "$bat = @'",
      "@echo off",
      "net session >nul 2>&1",
      "if errorlevel 1 (",
      "  powershell -NoProfile -Command \"Start-Process -FilePath '%~f0' -Verb RunAs\"",
      "  exit /b",
      ")",
      'cd /d "%~dp0"',
      `title MinerDeck Agent (${rigName})`,
      "node minerdeck.cjs agent",
      "pause",
      "'@",
      "Set-Content -Path (Join-Path $dir 'start_agent.bat') -Value $bat -Encoding ASCII",
      "",
      "# Open firewall for LAN + Tailscale if running elevated",
      "$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
      "if ($isAdmin) {",
      "  netsh advfirewall firewall delete rule name='MinerDeck agent (LAN + Tailscale)' >$null 2>&1",
      "  netsh advfirewall firewall add rule name='MinerDeck agent (LAN + Tailscale)' dir=in action=allow protocol=TCP localport=8421 remoteip=LocalSubnet,100.64.0.0/10 >$null",
      "  Write-Host 'Firewall rule added for TCP 8421 (LAN + Tailscale).' -ForegroundColor Green",
      "} else {",
      "  Write-Host 'Note: Not running as Admin — if desktop cannot reach port 8421, allow TCP 8421 in Windows Firewall.' -ForegroundColor Yellow",
      "}",
      "",
      "# Pick best reachable address for this rig (prefer Tailscale IPv4, else LAN IPv4, else hostname)",
      "$myHost = $env:COMPUTERNAME",
      "$ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }",
      "$tsIp = ($ips | Where-Object { $_.IPAddress -match '^100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\.' } | Select-Object -First 1).IPAddress",
      "$lanIp = ($ips | Where-Object { $_.IPAddress -match '^(192\\.168\\.|10\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.)' } | Select-Object -First 1).IPAddress",
      "if ($tsIp) { $myHost = $tsIp } elseif ($lanIp) { $myHost = $lanIp }",
      "",
      '$payload = @{ name = $info.name; url = "https://${myHost}:8421"; certFingerprint = $info.fingerprint256; agentKey = $info.agentKey } | ConvertTo-Json',
      `Invoke-RestMethod -Method Post -Uri ${psQuote(`${baseUrl}/complete`)} -ContentType 'application/json' -Body $payload | Out-Null`,
      'Write-Host "Paired with desktop as https://${myHost}:8421! Starting agent..." -ForegroundColor Green',
      'Write-Host "Tip: Run $dir\\start_agent.bat anytime (or add it to Task Scheduler for login autostart)." -ForegroundColor Cyan',
      "& node (Join-Path $dir 'minerdeck.cjs') agent",
      "",
    ].join("\r\n");
  }

  private async handle(req: IncomingMessage, res: ServerResponse, relDir: string): Promise<void> {
    const remoteIp = req.socket.remoteAddress ?? "";
    if (!isLoopbackIp(remoteIp) && !ipInCidrs(remoteIp, PAIR_CIDRS)) {
      sendText(res, 403, "forbidden");
      return;
    }
    if (!this.token || !this.expiresAt || Date.now() >= this.expiresAt) {
      sendText(res, 410, "pairing expired");
      return;
    }

    const pathname = (req.url ?? "/").split("?")[0]!;
    // Accept short `/p/<code>` (install script) and `/pair/<code>/<subpath>` (case-insensitive, hyphens optional)
    const shortMatch = pathname.match(/^\/p\/([^/]+)\/?$/);
    const fullMatch = pathname.match(/^\/pair\/([^/]+)\/(.+)$/);
    const provided = shortMatch?.[1] ?? fullMatch?.[1] ?? null;
    if (!provided || !safeEqual(normalizeCode(provided), normalizeCode(this.token))) {
      this.badAttempts++;
      if (this.badAttempts >= 5) {
        this.d.state.log("pairing cancelled after 5 invalid code attempts");
        void this.cancel();
      }
      sendText(res, 403, "invalid pairing code");
      return;
    }

    const sub = shortMatch ? "install.ps1" : fullMatch![2]!;
    const hostHdr = req.headers.host ?? `127.0.0.1:${this.port}`;
    const baseUrl = `http://${hostHdr}/pair/${this.token.toLowerCase()}`;

    if (req.method === "GET" && sub === "install.ps1") {
      sendText(res, 200, this.renderInstallScript(baseUrl));
      return;
    }

    if (req.method === "GET" && (sub === "files/minerdeck.cjs" || sub === "files/minerdeck-ctrlc.exe")) {
      const fileName = sub.slice("files/".length);
      const full = path.join(relDir, fileName);
      if (!existsSync(full)) {
        sendText(res, 404, "file not found");
        return;
      }
      const buf = await readFile(full);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.length),
        "Cache-Control": "no-store",
      });
      res.end(buf);
      return;
    }

    if (req.method === "POST" && sub === "complete") {
      let body: Record<string, unknown>;
      try {
        const raw = await readJson(req);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          sendText(res, 400, "expected json object");
          return;
        }
        body = raw as Record<string, unknown>;
      } catch (e) {
        sendText(res, 400, (e as Error).message);
        return;
      }

      const name = typeof body.name === "string" && NAME_RE.test(body.name) ? body.name : this.name!;
      const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
      const fp = typeof body.certFingerprint === "string" ? body.certFingerprint.trim().toUpperCase() : "";
      const agentKey = typeof body.agentKey === "string" ? body.agentKey.trim() : "";
      if (!rawUrl.startsWith("https://") || !FINGERPRINT_RE.test(fp) || agentKey.length < 16) {
        sendText(res, 400, "invalid pairing registration payload");
        return;
      }
      // If the rig reported a hostname or IP, prefer what it sent; fallback to peer IP if empty.
      const peerIp = normalizeIp(remoteIp);
      const finalUrl = rawUrl || `https://${peerIp}:8421`;

      const cur = this.d.state.config;
      const others = cur.agents.filter((a) => a.name !== name);
      const next = parseConfig({
        ...cur,
        agents: [...others, { name, url: finalUrl, certFingerprint: fp }],
      });
      if (this.d.saveConfig) await this.d.saveConfig(next);
      if (this.d.updateAgentKeys) await this.d.updateAgentKeys({ [name]: agentKey });
      this.d.state.config = next;
      this.paired = true;
      this.pairedUrl = finalUrl;
      this.d.state.log(`paired remote rig "${name}" (${finalUrl})`);
      this.d.onPaired?.(name, finalUrl);
      sendText(res, 200, JSON.stringify({ ok: true, name, url: finalUrl }), "application/json");
      // Single-use token: shut down the temporary pairing server right after response flushes
      setTimeout(() => void this.cancel(), 150);
      return;
    }

    sendText(res, 404, "not found");
  }
}
