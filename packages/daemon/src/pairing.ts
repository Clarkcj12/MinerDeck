/**
 * 1-command rig pairing:
 *   Starts a temporary, single-use, 10-minute HTTP server restricted to LAN + Tailscale CIDRs
 *   so a remote rig (e.g. laptop) can download `minerdeck.cjs` + `minerdeck-ctrlc.exe`, run
 *   `minerdeck.cjs agent --init`, and register its HTTPS URL + pinned SHA-256 cert fingerprint
 *   + agentKey back to this dashboard — zero manual file transfers or key copy-pasting.
 */
import { parseConfig, type Config } from "@minerdeck/core";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import path from "node:path";
import { ipInCidrs, isLoopbackIp, normalizeIp, safeEqual } from "./auth.js";
import { isSea } from "./sea.js";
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
  linuxCommands?: Array<{ label: string; command: string }>;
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
  const baseDir = import.meta.dirname || path.dirname(process.execPath);
  const candidates = [
    path.dirname(process.execPath),
    path.resolve(baseDir, "../../../release/minerdeck-win-x64"),
    path.resolve(baseDir, "../../../../release/minerdeck-win-x64"),
    path.resolve(baseDir, "../../../release/minerdeck-linux-x64"),
    path.resolve(baseDir, "../../../../release/minerdeck-linux-x64"),
    baseDir,
  ];
  return candidates.find(
    (d) =>
      existsSync(path.join(d, "minerdeck.exe")) ||
      existsSync(path.join(d, "minerdeck")) ||
      existsSync(path.join(d, "minerdeck.cjs")),
  );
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
  // Pairing is plain HTTP: only Tailscale (WireGuard) encrypts it. See SECURITY.md.
  for (const ip of tailscale) add(`Tailscale (${ip}) — encrypted, recommended`, ip);
  for (const ip of lan) add(`LAN (${ip}) — unencrypted, trusted network only`, ip);
  const h = hostname();
  if (h) add(`Hostname (${h}) — unencrypted, trusted network only`, h);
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

const sha256Hex = (buf: Buffer) => createHash("sha256").update(buf).digest("hex").toUpperCase();

/** Max wrong pairing codes per source IP before that IP is refused, and in total before pairing is cancelled. */
const MAX_BAD_PER_IP = 5;
const MAX_BAD_TOTAL = 25;

interface PairFile {
  buf: Buffer;
  sha256: string;
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export class PairingManager {
  private server: http.Server | null = null;
  private token: string | null = null;
  private badAttempts = 0;
  private badAttemptsByIp = new Map<string, number>();
  /** Agent files read once at start(), so the hashes in install.ps1 always match the bytes served. */
  private files = new Map<string, PairFile>();
  private name: string | null = null;
  private expiresAt: number | null = null;
  private expiryTimer: NodeJS.Timeout | null = null;
  private port = 0;
  private paired = false;
  private pairedUrl: string | null = null;

  constructor(private d: PairingDeps) {}

  status(): PairingStatus {
    const active = Boolean(this.server && this.token && this.expiresAt && Date.now() < this.expiresAt);
    const hosts = active && this.token && this.port ? localAdvertisedHosts() : [];
    const tokLower = this.token?.toLowerCase() ?? "";
    const commands = hosts.map(({ label, host }) => ({
      label,
      command: `irm http://${host}:${this.port}/p/${tokLower} | iex`,
    }));
    const linuxCommands = hosts.map(({ label, host }) => ({
      label,
      command: `curl -fsSL http://${host}:${this.port}/sh/${tokLower} | sh`,
    }));
    return {
      active,
      paired: this.paired,
      name: this.name,
      expiresAt: active ? this.expiresAt : null,
      commands,
      linuxCommands,
      pairedUrl: this.pairedUrl,
    };
  }

  async start(rawName: string, bindPort = 0): Promise<PairingStatus> {
    const name = rawName.trim();
    if (!NAME_RE.test(name)) {
      throw new Error("rig name must be 1–64 characters: letters, digits, . _ - only");
    }
    const relDir = this.d.releaseDir ?? findReleaseDir();
    const standaloneSelf = !this.d.releaseDir && isSea();
    const files = new Map<string, PairFile>();
    if (standaloneSelf) {
      const selfName = process.platform === "win32" ? "minerdeck.exe" : "minerdeck";
      const selfBuf = await readFile(process.execPath);
      files.set(selfName, { buf: selfBuf, sha256: sha256Hex(selfBuf) });
      const siblingDir = path.dirname(process.execPath);
      for (const extra of ["minerdeck-ctrlc.exe", "minerdeck.cjs"]) {
        const full = path.join(siblingDir, extra);
        if (!existsSync(full)) continue;
        const buf = await readFile(full);
        files.set(extra, { buf, sha256: sha256Hex(buf) });
      }
    } else if (relDir) {
      for (const fileName of ["minerdeck.exe", "minerdeck", "minerdeck.cjs", "minerdeck-ctrlc.exe"]) {
        const full = path.join(relDir, fileName);
        if (!existsSync(full)) continue;
        const buf = await readFile(full);
        files.set(fileName, { buf, sha256: sha256Hex(buf) });
      }
    }
    if (!files.has("minerdeck.exe") && !files.has("minerdeck") && !files.has("minerdeck.cjs")) {
      throw new Error("agent binary or bundle not found — run `pnpm package:release` on this machine first");
    }

    await this.cancel();
    this.files = files;
    this.token = generatePairingCode();
    this.badAttempts = 0;
    this.badAttemptsByIp.clear();
    this.name = name;
    this.paired = false;
    this.pairedUrl = null;
    const ttl = this.d.ttlMs ?? 10 * 60_000;
    this.expiresAt = Date.now() + ttl;

    const srv = http.createServer((req, res) => {
      void this.handle(req, res);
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
    this.files = new Map();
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
    const useExe = this.files.has("minerdeck.exe");
    const mainFile = useExe ? "minerdeck.exe" : "minerdeck.cjs";
    const mainHash = this.files.get(mainFile)?.sha256 ?? "";
    const exeHash = this.files.get("minerdeck-ctrlc.exe")?.sha256 ?? "";
    const runInit = useExe
      ? `$initJson = & (Join-Path $dir 'minerdeck.exe') agent --init --name ${psQuote(rigName)} --coin ${psQuote(cfg.coin)} --wallet ${psQuote(cfg.wallet)} --pool ${psQuote(cfg.pool.adapter)} --pool-url ${psQuote(poolUrl)} --miner $minerAdapter --exe $exePath --price-per-kwh ${String(cfg.electricity.pricePerKwh)}`
      : `$initJson = & node (Join-Path $dir 'minerdeck.cjs') agent --init --name ${psQuote(rigName)} --coin ${psQuote(cfg.coin)} --wallet ${psQuote(cfg.wallet)} --pool ${psQuote(cfg.pool.adapter)} --pool-url ${psQuote(poolUrl)} --miner $minerAdapter --exe $exePath --price-per-kwh ${String(cfg.electricity.pricePerKwh)}`;
    const batRun = useExe ? "minerdeck.exe agent" : "node minerdeck.cjs agent";
    const finalStart = useExe
      ? "& (Join-Path $dir 'minerdeck.exe') agent"
      : "& node (Join-Path $dir 'minerdeck.cjs') agent";
    return [
      "$ErrorActionPreference = 'Stop'",
      `Write-Host '=== MinerDeck 1-Command Rig Pairing (${rigName}) ===' -ForegroundColor Cyan`,
      ...(useExe
        ? []
        : [
            "if (-not (Get-Command node -ErrorAction SilentlyContinue)) {",
            "  throw 'Node.js is required on this machine (https://nodejs.org/). Install Node.js and re-run.'",
            "}",
          ]),
      "$dir = Join-Path $env:USERPROFILE 'Mining\\minerdeck'",
      "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
      `Write-Host 'Downloading ${useExe ? "standalone agent binary" : "agent bundle"} from desktop...'`,
      `Invoke-WebRequest -UseBasicParsing -Uri ${psQuote(`${baseUrl}/files/${mainFile}`)} -OutFile (Join-Path $dir ${psQuote(mainFile)})`,
      `$mainBin = Join-Path $dir ${psQuote(mainFile)}`,
      `if ((Get-FileHash $mainBin -Algorithm SHA256).Hash -ne ${psQuote(mainHash)}) { Remove-Item $mainBin; throw '${mainFile} failed its SHA-256 check - re-run the pairing command' }`,
      ...(exeHash
        ? [
            `try { Invoke-WebRequest -UseBasicParsing -Uri ${psQuote(`${baseUrl}/files/minerdeck-ctrlc.exe`)} -OutFile (Join-Path $dir 'minerdeck-ctrlc.exe') } catch {}`,
            `$ctrlc = Join-Path $dir 'minerdeck-ctrlc.exe'`,
            `if ((Test-Path $ctrlc) -and (Get-FileHash $ctrlc -Algorithm SHA256).Hash -ne ${psQuote(exeHash)}) { Remove-Item $ctrlc; throw 'minerdeck-ctrlc.exe failed its SHA-256 check - re-run the pairing command' }`,
          ]
        : []),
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
      "  $exePath = (Read-Host 'Full path to krig-miner.exe or bzminer.exe').Trim('\"', \"'\")",
      "  if ($exePath -match 'bzminer') { $minerAdapter = 'bzminer' }",
      "}",
      'Write-Host "Using $minerAdapter at $exePath" -ForegroundColor Green',
      "",
      "# Initialize config, self-signed TLS cert, and agentKey",
      runInit,
      "$info = $initJson | ConvertFrom-Json",
      'Write-Host "Agent certificate fingerprint: $($info.fingerprint256)" -ForegroundColor Cyan',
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
      batRun,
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
      finalStart,
      "",
    ].join("\r\n");
  }

  private renderLinuxInstallScript(baseUrl: string): string {
    const cfg = this.d.state.config;
    const firstProf = Object.values(cfg.machine.profiles)[0];
    const poolUrl = firstProf?.pool.url ?? "stratum+ssl://prl.kryptex.network:8048";
    const rigName = this.name ?? "rig";
    const useBin = this.files.has("minerdeck");
    const mainFile = useBin ? "minerdeck" : "minerdeck.cjs";
    const mainHash = this.files.get(mainFile)?.sha256.toLowerCase() ?? "";
    return [
      "#!/usr/bin/env sh",
      "set -eu",
      `printf '\\n=== MinerDeck 1-Command Rig Pairing (%s) ===\\n' ${shQuote(rigName)}`,
      ...(useBin
        ? []
        : [
            "command -v node >/dev/null 2>&1 || { echo 'Node.js is required (https://nodejs.org/).'; exit 1; }",
          ]),
      'DIR="$HOME/minerdeck"',
      'mkdir -p "$DIR"',
      `curl -fsSL ${shQuote(`${baseUrl}/files/${mainFile}`)} -o "$DIR/${mainFile}"`,
      `ACTUAL=$(sha256sum "$DIR/${mainFile}" | awk '{print tolower($1)}')`,
      `if [ "$ACTUAL" != ${shQuote(mainHash)} ]; then rm -f "$DIR/${mainFile}"; echo 'SHA-256 check failed'; exit 1; fi`,
      ...(useBin ? ['chmod +x "$DIR/minerdeck"'] : []),
      "MINER='krig'",
      "EXE=$(command -v krig-miner 2>/dev/null || find \"$HOME\" -maxdepth 3 -name 'krig-miner' -type f 2>/dev/null | head -n1 || true)",
      'if [ -z "$EXE" ]; then',
      "  EXE=$(command -v bzminer 2>/dev/null || find \"$HOME\" -maxdepth 3 -name 'bzminer' -type f 2>/dev/null | head -n1 || true)",
      "  [ -n \"$EXE\" ] && MINER='bzminer'",
      "fi",
      'if [ -z "$EXE" ]; then',
      "  printf 'Full path to miner binary (krig-miner / bzminer / lolMiner / rigel): '",
      "  read -r EXE </dev/tty",
      "  case \"$EXE\" in *bzminer*) MINER='bzminer';; *lolMiner*) MINER='lolminer';; *rigel*) MINER='rigel';; esac",
      "fi",
      useBin
        ? `INIT_JSON=$("$DIR/minerdeck" agent --init --name ${shQuote(rigName)} --coin ${shQuote(cfg.coin)} --wallet ${shQuote(cfg.wallet)} --pool ${shQuote(cfg.pool.adapter)} --pool-url ${shQuote(poolUrl)} --miner "$MINER" --exe "$EXE" --price-per-kwh ${String(cfg.electricity.pricePerKwh)})`
        : `INIT_JSON=$(node "$DIR/minerdeck.cjs" agent --init --name ${shQuote(rigName)} --coin ${shQuote(cfg.coin)} --wallet ${shQuote(cfg.wallet)} --pool ${shQuote(cfg.pool.adapter)} --pool-url ${shQuote(poolUrl)} --miner "$MINER" --exe "$EXE" --price-per-kwh ${String(cfg.electricity.pricePerKwh)})`,
      "MY_HOST=$(ip -4 addr show 2>/dev/null | awk '/inet 100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\./ {sub(/\\/.*/,\"\",$2); print $2; exit}')",
      "if [ -z \"$MY_HOST\" ]; then MY_HOST=$(hostname -I 2>/dev/null | awk '{print $1}'); fi",
      'if [ -z "$MY_HOST" ]; then MY_HOST=$(hostname); fi',
      ...(useBin
        ? [
            'AG_NAME=$(printf "%s" "$INIT_JSON" | sed -n \'s/.*"name":"\\([^"]*\\)".*/\\1/p\')',
            'AG_FP=$(printf "%s" "$INIT_JSON" | sed -n \'s/.*"fingerprint256":"\\([^"]*\\)".*/\\1/p\')',
            'AG_KEY=$(printf "%s" "$INIT_JSON" | sed -n \'s/.*"agentKey":"\\([^"]*\\)".*/\\1/p\')',
            'PAYLOAD=$(printf \'{"name":"%s","url":"https://%s:8421","certFingerprint":"%s","agentKey":"%s"}\' "$AG_NAME" "$MY_HOST" "$AG_FP" "$AG_KEY")',
          ]
        : [
            'PAYLOAD=$(node -e "const d=JSON.parse(process.argv[1]); console.log(JSON.stringify({name:d.name,url:\'https://\'+process.argv[2]+\':8421\',certFingerprint:d.fingerprint256,agentKey:d.agentKey}))" "$INIT_JSON" "$MY_HOST")',
          ]),
      `curl -fsSL -X POST -H 'Content-Type: application/json' -d "$PAYLOAD" ${shQuote(`${baseUrl}/complete`)} >/dev/null`,
      useBin
        ? "echo \"Paired as https://$MY_HOST:8421! Starting agent (tip: run '$DIR/minerdeck install-service --agent' for systemd autostart)...\""
        : "echo \"Paired as https://$MY_HOST:8421! Starting agent (tip: run 'node $DIR/minerdeck.cjs install-service --agent' for systemd autostart)...\"",
      useBin ? 'exec "$DIR/minerdeck" agent' : 'exec node "$DIR/minerdeck.cjs" agent',
      "",
    ].join("\n");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
    // Accept short `/p/<code>` (Windows PS), `/sh/<code>` (Linux sh), and `/pair/<code>/<subpath>`
    const shortMatch = pathname.match(/^\/p\/([^/]+)\/?$/);
    const shMatch = pathname.match(/^\/sh\/([^/]+)\/?$/);
    const fullMatch = pathname.match(/^\/pair\/([^/]+)\/(.+)$/);
    const provided = shortMatch?.[1] ?? shMatch?.[1] ?? fullMatch?.[1] ?? null;
    // Stray requests (favicon, port probes) aren't guesses: don't let them cancel pairing.
    if (!provided) {
      sendText(res, 404, "not found");
      return;
    }
    const peer = normalizeIp(remoteIp);
    if ((this.badAttemptsByIp.get(peer) ?? 0) >= MAX_BAD_PER_IP) {
      sendText(res, 429, "too many invalid pairing codes");
      return;
    }
    if (!safeEqual(normalizeCode(provided), normalizeCode(this.token))) {
      this.badAttemptsByIp.set(peer, (this.badAttemptsByIp.get(peer) ?? 0) + 1);
      this.badAttempts++;
      if (this.badAttempts >= MAX_BAD_TOTAL) {
        this.d.state.log(`pairing cancelled after ${MAX_BAD_TOTAL} invalid code attempts`);
        // Cancel after the 403 is written: cancel() closes every open connection, this one included.
        res.once("finish", () => void this.cancel());
      }
      sendText(res, 403, "invalid pairing code");
      return;
    }

    const sub = shortMatch ? "install.ps1" : shMatch ? "install.sh" : fullMatch![2]!;
    const hostHdr = req.headers.host ?? `127.0.0.1:${this.port}`;
    const baseUrl = `http://${hostHdr}/pair/${this.token.toLowerCase()}`;

    if (req.method === "GET" && sub === "install.ps1") {
      sendText(res, 200, this.renderInstallScript(baseUrl));
      return;
    }

    if (req.method === "GET" && sub === "install.sh") {
      sendText(res, 200, this.renderLinuxInstallScript(baseUrl), "text/x-shellscript; charset=utf-8");
      return;
    }

    if (
      req.method === "GET" &&
      (sub === "files/minerdeck.exe" ||
        sub === "files/minerdeck" ||
        sub === "files/minerdeck.cjs" ||
        sub === "files/minerdeck-ctrlc.exe")
    ) {
      const file = this.files.get(sub.slice("files/".length));
      if (!file) {
        sendText(res, 404, "file not found");
        return;
      }
      const { buf } = file;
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

      // Always register under the name chosen on the desktop: the rig must not pick (and overwrite) another agent.
      const name = this.name!;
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
      this.d.state.log(`paired remote rig "${name}" (${finalUrl}, cert ${fp.slice(0, 23)}…)`);
      this.d.onPaired?.(name, finalUrl);
      sendText(res, 200, JSON.stringify({ ok: true, name, url: finalUrl }), "application/json");
      // Single-use token: shut down the temporary pairing server right after response flushes
      setTimeout(() => void this.cancel(), 150);
      return;
    }

    sendText(res, 404, "not found");
  }
}
