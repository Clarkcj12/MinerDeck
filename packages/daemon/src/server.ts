/**
 * Main Dashboard HTTP + Server-Sent Events server (pure node:http, zero runtime deps).
 *
 * Security model (see SECURITY.md):
 *   - Localhost (127.0.0.1 / ::1): no password, but Host allowlist + Origin + X-CSRF-Token on POST.
 *   - Remote access (opt-in CIDR allowlist): requires scrypt password login -> HttpOnly SameSite=Strict
 *     session cookie, plus per-session CSRF token and Origin/Host checks.
 */
import { ConfigError, coinsPerDay, monthProjectionKwh, parseConfig, type Config } from "@minerdeck/core";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { AgentControlBody, AgentPoller } from "./agent.js";
import {
  RateLimiter,
  SessionStore,
  classifyClient,
  hostAllowed,
  originAllowed,
  parseCookies,
  safeEqual,
  verifyPassword,
  type ClientKind,
} from "./auth.js";
import type { Autotune } from "./autotune.js";
import type { Ledger, PayoutRow, PeriodTotal, PoolAudit } from "./ledger.js";
import { renderMetrics } from "./metrics.js";
import type { PairingManager } from "./pairing.js";
import type { ProcessManager } from "./process.js";
import type { State } from "./state.js";
import type { Secrets } from "./store.js";

const COOKIE_NAME = "minerdeck_session";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

interface LedgerCache {
  at: number;
  totals: Record<"today" | "month" | "year" | "all", PeriodTotal>;
  payouts: PayoutRow[];
  mtdKwh: number;
  audit: PoolAudit;
}

export interface DashboardServerDeps {
  state: State;
  ledger: Ledger;
  processManager: ProcessManager;
  autotune?: Autotune;
  agents?: AgentPoller;
  pairing?: PairingManager;
  getSecrets: () => Secrets;
  saveConfig?: (cfg: Config) => Promise<void>;
  updateAgentKeys?: (keys: Record<string, string>) => Promise<void>;
  webDistDir?: string;
}

function readJsonBody(req: IncomingMessage, maxBytes = 8192): Promise<unknown> {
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
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid json"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, code: number, data: unknown, extra?: Record<string, string>): void {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    ...extra,
  });
  res.end(body);
}

export class DashboardServer {
  private server: http.Server;
  private sessions = new SessionStore();
  private loginLimiter = new RateLimiter(10, 5 * 60_000);
  private sseClients = new Set<ServerResponse>();
  private ledgerCache: LedgerCache | null = null;
  private boundPort = 0;
  private pushTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private onStateChange: () => void;

  constructor(private d: DashboardServerDeps) {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    this.onStateChange = () => this.schedulePush();
    this.d.state.on("change", this.onStateChange);
  }

  /** Call after writing new samples or syncing payouts so the cached ledger view refreshes. */
  invalidateLedgerCache(): void {
    this.ledgerCache = null;
  }

  listen(port?: number, host?: string): Promise<number> {
    const cfg = this.d.state.config.server;
    const bindPort = port ?? cfg.port;
    const bindHost = host ?? (cfg.remoteAccess.enabled ? "0.0.0.0" : "127.0.0.1");
    if (cfg.remoteAccess.enabled && !this.d.getSecrets().passwordHash) {
      return Promise.reject(
        new Error(
          "remoteAccess.enabled requires a password hash in secrets.json (run `minerdeck set-password`)",
        ),
      );
    }
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(bindPort, bindHost, () => {
        this.server.off("error", reject);
        this.boundPort = (this.server.address() as AddressInfo).port;
        this.keepaliveTimer = setInterval(() => {
          this.sessions.prune();
          for (const res of this.sseClients) {
            try {
              res.write(": ping\n\n");
            } catch {
              this.sseClients.delete(res);
            }
          }
        }, 15_000);
        resolve(this.boundPort);
      });
    });
  }

  close(): Promise<void> {
    this.d.state.off("change", this.onStateChange);
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.sseClients.clear();
    void this.d.pairing?.cancel();
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private getLedgerSummary(now = new Date()): LedgerCache {
    const nowMs = now.getTime();
    if (this.ledgerCache && nowMs - this.ledgerCache.at < 55_000) return this.ledgerCache;
    const { electricity } = this.d.state.config;
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const net = this.d.state.pool.network;
    const fallbackPerHash = net ? coinsPerDay(1, net, 0) : 0;
    this.ledgerCache = {
      at: nowMs,
      totals: this.d.ledger.totals(now, {
        pricePerKwh: electricity.pricePerKwh,
        ...(electricity.heating ? { heating: electricity.heating } : {}),
      }),
      payouts: this.d.ledger.payouts(10),
      mtdKwh: this.d.ledger.energyKwh(monthStart),
      audit: this.d.ledger.poolAudit(7, fallbackPerHash, nowMs),
    };
    return this.ledgerCache;
  }

  buildPayload(now = new Date()) {
    const snap = this.d.state.snapshot(now);
    const led = this.getLedgerSummary(now);
    const currentWatts = snap.machines.reduce((s, m) => s + (m.watts ?? 0), 0);
    const rate = snap.pricePerKwh;
    const projKwh = monthProjectionKwh(led.mtdKwh, currentWatts, now);
    return {
      ...snap,
      tune: this.d.autotune?.progress ?? null,
      ledger: led.totals,
      payouts: led.payouts,
      audit: led.audit,
      bill: {
        kwhPerDay: (currentWatts * 24) / 1000,
        mtdKwh: led.mtdKwh,
        mtdCost: led.mtdKwh * rate,
        projKwh,
        projCost: projKwh * rate,
      },
    };
  }

  private schedulePush(): void {
    if (!this.sseClients.size || this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      if (!this.sseClients.size) return;
      const frame = `data: ${JSON.stringify(this.buildPayload())}\n\n`;
      for (const res of this.sseClients) {
        try {
          res.write(frame);
        } catch {
          this.sseClients.delete(res);
        }
      }
    }, 250);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const cfg = this.d.state.config.server;
    const remoteIp = req.socket.remoteAddress ?? "";
    const kind = classifyClient(remoteIp, cfg.remoteAccess.enabled, cfg.remoteAccess.allow);
    const port = this.boundPort || cfg.port;
    const hostHdr = req.headers.host;
    if (!kind || !hostAllowed(hostHdr, kind, port, cfg.remoteAccess.allow)) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${hostHdr ?? "127.0.0.1"}`);
    const pathname = url.pathname;
    const cookies = parseCookies(req.headers.cookie);
    const session = this.sessions.get(cookies[COOKIE_NAME]);
    const authenticated = kind === "local" || session !== null;
    const expectedCsrf = kind === "local" ? this.sessions.localCsrf : (session?.csrf ?? null);

    if (pathname === "/metrics") {
      this.serveMetrics(req, res, kind, session !== null);
      return;
    }

    // Public auth status & login (allowed for allowed-CIDR remote clients before login)
    if (req.method === "GET" && pathname === "/api/auth/status") {
      sendJson(res, 200, {
        client: kind,
        remoteAccess: cfg.remoteAccess.enabled,
        authenticated,
        needsPassword: kind === "remote" && !authenticated,
        needsSetup: false,
        csrfToken: authenticated ? expectedCsrf : null,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/login") {
      if (!originAllowed(req.headers.origin, hostHdr)) {
        sendJson(res, 403, { error: "origin mismatch" });
        return;
      }
      if (!this.loginLimiter.allow(remoteIp)) {
        sendJson(res, 429, { error: "too many login attempts — wait 5 minutes" });
        return;
      }
      const pwHash = this.d.getSecrets().passwordHash;
      if (!pwHash) {
        sendJson(res, 503, { error: "password not configured" });
        return;
      }
      let password: string;
      try {
        const raw = (await readJsonBody(req)) as Record<string, unknown>;
        password = typeof raw.password === "string" ? raw.password : "";
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message });
        return;
      }
      if (!(await verifyPassword(password, pwHash))) {
        sendJson(res, 401, { error: "invalid password" });
        return;
      }
      const created = this.sessions.create();
      const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
      sendJson(
        res,
        200,
        { ok: true, csrfToken: created.csrf },
        {
          "Set-Cookie": `${COOKIE_NAME}=${created.id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${7 * 86_400}${secure}`,
        },
      );
      return;
    }

    // API routes require authentication when accessed remotely
    if (pathname.startsWith("/api/")) {
      if (!authenticated) {
        sendJson(res, 401, { error: "authentication required" });
        return;
      }
      // Every mutating API request must carry matching CSRF token + valid Origin
      if (req.method !== "GET" && req.method !== "HEAD") {
        const csrfHdr = req.headers["x-csrf-token"];
        const csrf = Array.isArray(csrfHdr) ? (csrfHdr[0] ?? "") : (csrfHdr ?? "");
        if (!originAllowed(req.headers.origin, hostHdr) || !expectedCsrf || !safeEqual(csrf, expectedCsrf)) {
          sendJson(res, 403, { error: "invalid csrf or origin" });
          return;
        }
      }
      await this.handleApi(req, res, pathname, url, kind, session?.id);
      return;
    }

    await this.serveStatic(res, pathname);
  }

  private async handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    url: URL,
    kind: Exclude<ClientKind, null>,
    sessionId?: string,
  ): Promise<void> {
    if (req.method === "POST" && pathname === "/api/auth/logout") {
      this.sessions.delete(sessionId);
      sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` },
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/state") {
      sendJson(res, 200, this.buildPayload());
      return;
    }

    if (req.method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify(this.buildPayload())}\n\n`);
      this.sseClients.add(res);
      req.on("close", () => this.sseClients.delete(res));
      return;
    }

    if (req.method === "GET" && pathname === "/api/history") {
      const hours = Math.max(1, Math.min(24 * 365, Number(url.searchParams.get("hours")) || 24));
      const bucket = hours <= 24 ? 5 : hours <= 24 * 7 ? 60 : 360;
      sendJson(res, 200, this.d.ledger.chart(hours, bucket));
      return;
    }

    if (req.method === "GET" && pathname === "/api/audit") {
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 50));
      sendJson(res, 200, this.d.ledger.recentAudit(limit));
      return;
    }

    if (req.method === "GET" && pathname === "/api/config") {
      const agentKeys = Object.keys(this.d.getSecrets().agents ?? {});
      sendJson(res, 200, {
        config: this.d.state.config,
        agentKeysPresent: agentKeys,
        canPersist: Boolean(this.d.saveConfig),
        canEdit: kind === "local",
      });
      return;
    }

    if (req.method === "PUT" && pathname === "/api/config") {
      // Config holds miner exePath/extraArgs, remote-access rules, agents and keys: changing it from a
      // remote session would turn the dashboard password into code execution on this machine.
      if (kind !== "local") {
        this.d.ledger.audit(kind, "config", "remote settings change refused", "forbidden");
        sendJson(res, 403, { error: "settings can only be changed on this machine (localhost)" });
        return;
      }
      let raw: Record<string, unknown>;
      try {
        const parsed = await readJsonBody(req, 65_536);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendJson(res, 400, { error: "expected JSON object" });
          return;
        }
        raw = parsed as Record<string, unknown>;
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message });
        return;
      }

      const candidate = raw.config ?? raw;
      let next: Config;
      try {
        next = parseConfig(candidate);
      } catch (e) {
        const issues = e instanceof ConfigError ? e.issues : [(e as Error).message];
        sendJson(res, 400, { error: "Invalid configuration", issues });
        return;
      }

      if (this.d.saveConfig) {
        await this.d.saveConfig(next);
      }
      if (
        raw.agentKeys &&
        typeof raw.agentKeys === "object" &&
        !Array.isArray(raw.agentKeys) &&
        this.d.updateAgentKeys
      ) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw.agentKeys as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) clean[k] = v.trim();
        }
        if (Object.keys(clean).length) await this.d.updateAgentKeys(clean);
      }
      this.d.state.config = next;
      this.invalidateLedgerCache();
      this.d.state.log("settings updated");
      this.d.ledger.audit(kind, "config", "updated settings", "ok");
      void this.d.agents?.pollAll({ fresh: true });
      sendJson(res, 200, {
        ok: true,
        config: next,
        agentKeysPresent: Object.keys(this.d.getSecrets().agents ?? {}),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/export/payouts.csv") {
      const yearParam = url.searchParams.get("year");
      const year = yearParam && /^\d{4}$/.test(yearParam) ? Number(yearParam) : undefined;
      const csv = this.d.ledger.payoutsCsv(this.d.state.config.currency, year);
      const body = Buffer.from(csv, "utf8");
      const coin = this.d.state.config.coin.replace(/[^a-z0-9_-]/gi, "");
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Length": String(body.length),
        "Content-Disposition": `attachment; filename="${coin}_mining_income_${year ?? "all"}.csv"`,
      });
      res.end(body);
      return;
    }

    if (req.method === "POST" && pathname === "/api/control") {
      let body: Record<string, unknown>;
      try {
        const raw = await readJsonBody(req);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          sendJson(res, 400, { error: "expected JSON object" });
          return;
        }
        body = raw as Record<string, unknown>;
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message });
        return;
      }
      const action = body.action;
      let result: string;
      if (action === "stop") {
        result = this.d.processManager.control("stop", kind);
      } else if (action === "resume") {
        result = this.d.processManager.control("resume", kind);
      } else if (action === "start" && typeof body.profile === "string") {
        result = this.d.processManager.control({ start: body.profile }, kind);
      } else if (action === "pause") {
        const mins = typeof body.minutes === "number" ? body.minutes : 120;
        result = this.d.processManager.control({ pauseMinutes: mins }, kind);
      } else if (action === "tune") {
        const prof =
          typeof body.profile === "string"
            ? body.profile
            : (this.d.state.config.machine.autostartProfile ??
              Object.keys(this.d.state.config.machine.profiles)[0]);
        if (!this.d.autotune || !prof) {
          sendJson(res, 400, { error: "autotune unavailable" });
          return;
        }
        result = this.d.autotune.start(prof);
      } else {
        sendJson(res, 400, { error: "unknown action" });
        return;
      }
      sendJson(res, 200, { result });
      return;
    }

    if (req.method === "GET" && pathname === "/api/pair/status") {
      if (!this.d.pairing) {
        sendJson(res, 200, {
          active: false,
          paired: false,
          name: null,
          expiresAt: null,
          commands: [],
          pairedUrl: null,
        });
        return;
      }
      sendJson(res, 200, this.d.pairing.status());
      return;
    }

    if (req.method === "POST" && pathname === "/api/pair/start") {
      // Pairing writes a new agent + key into the config, so it is local-only like PUT /api/config.
      if (kind !== "local") {
        sendJson(res, 403, { error: "rig pairing can only be started on this machine (localhost)" });
        return;
      }
      if (!this.d.pairing) {
        sendJson(res, 400, { error: "pairing unavailable in this mode" });
        return;
      }
      let name = "laptop";
      try {
        const raw = (await readJsonBody(req)) as Record<string, unknown>;
        if (typeof raw.name === "string" && raw.name.trim()) name = raw.name.trim();
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message });
        return;
      }
      try {
        const st = await this.d.pairing.start(name);
        this.d.ledger.audit(kind, "pair:start", name, "ok");
        sendJson(res, 200, st);
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/pair/cancel") {
      await this.d.pairing?.cancel();
      sendJson(res, 200, { ok: true });
      return;
    }

    const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)\/control$/);
    if (req.method === "POST" && agentMatch) {
      if (!this.d.agents) {
        sendJson(res, 400, { error: "agents not configured" });
        return;
      }
      let body: AgentControlBody;
      try {
        body = (await readJsonBody(req)) as AgentControlBody;
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message });
        return;
      }
      const name = decodeURIComponent(agentMatch[1]!);
      const result = await this.d.agents.control(name, body);
      this.d.ledger.audit(kind, `agent:${name}:${body.action}`, JSON.stringify(body), result);
      sendJson(res, 200, { result });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  }

  /**
   * Prometheus scrape endpoint. Localhost needs nothing more (the Host check above still applies).
   * Remote clients must already be inside remoteAccess.allow and then present either a dashboard
   * session or `Authorization: Bearer <token>` matching secrets.metricsTokenHash.
   */
  private serveMetrics(
    req: IncomingMessage,
    res: ServerResponse,
    kind: Exclude<ClientKind, null>,
    hasSession: boolean,
  ): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      res.end("method not allowed\n");
      return;
    }
    if (kind === "remote" && !hasSession) {
      const auth = req.headers.authorization ?? "";
      const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
      const want = this.d.getSecrets().metricsTokenHash;
      const got = m ? createHash("sha256").update(m[1]!).digest("hex") : "";
      if (!want || !m || !safeEqual(got, want)) {
        res.writeHead(401, {
          "WWW-Authenticate": 'Bearer realm="minerdeck"',
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(
          want
            ? "invalid or missing bearer token\n"
            : "run `minerdeck metrics-token` to enable remote scraping\n",
        );
        return;
      }
    }
    const body = Buffer.from(renderMetrics(this.d.state), "utf8");
    res.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  private async serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    if (this.d.webDistDir) {
      const root = path.resolve(this.d.webDistDir);
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const candidate = path.resolve(root, rel);
      if (candidate.startsWith(root + path.sep) || candidate === path.join(root, "index.html")) {
        for (const target of [candidate, path.join(root, "index.html")]) {
          try {
            const st = await stat(target);
            if (!st.isFile()) continue;
            const buf = await readFile(target);
            const ext = path.extname(target).toLowerCase();
            res.writeHead(200, {
              "Content-Type": MIME[ext] ?? "application/octet-stream",
              "Content-Length": String(buf.length),
            });
            res.end(buf);
            return;
          } catch {
            /* try fallback */
          }
        }
      }
    }
    // Minimal built-in status page when packages/web isn't built yet
    const html = Buffer.from(
      `<!doctype html><meta charset="utf-8"><title>MinerDeck</title>
<body style="font:14px/1.5 system-ui;background:#0f1115;color:#e6e8ee;padding:24px">
<h1>MinerDeck Daemon</h1>
<p>API is live. Endpoints: <a style="color:#5aa9ff" href="/api/state">/api/state</a> ·
<a style="color:#5aa9ff" href="/api/events">/api/events</a> ·
<a style="color:#5aa9ff" href="/api/history?hours=24">/api/history</a> ·
<a style="color:#5aa9ff" href="/api/export/payouts.csv">/api/export/payouts.csv</a></p>
</body>`,
      "utf8",
    );
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": String(html.length) });
    res.end(html);
  }
}
