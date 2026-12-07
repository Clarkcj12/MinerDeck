/**
 * Remote rig agent transport:
 *   - AgentServer: HTTPS server on a remote rig (self-signed cert + X-Agent-Key + CIDR allowlist)
 *   - AgentPoller: dashboard-side poller & remote control forwarder with pooled SHA-256 cert pinning
 */
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "@minerdeck/core";
import { ipInCidrs, isLoopbackIp, safeEqual } from "./auth.js";
import type { Autotune } from "./autotune.js";
import type { ProcessManager } from "./process.js";
import { AGENT_PROTOCOL_VERSION, DAEMON_VERSION, type AgentReport, type State } from "./state.js";
import type { Secrets } from "./store.js";
import { PinnedAgentPool, pinnedHttpsJson, type AgentCert } from "./tls.js";

const DEFAULT_AGENT_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fd7a:115c:a1e0::/48",
  "fc00::/7",
];

export type AgentControlBody =
  | { action: "stop" }
  | { action: "resume" }
  | { action: "start"; profile: string }
  | { action: "pause"; minutes?: number }
  | { action: "tune"; profile?: string }
  | { action: "tune-cancel" };

export interface AgentServerDeps {
  state: State;
  cert: AgentCert;
  agentKey: string;
  processManager: ProcessManager;
  autotune?: Autotune;
  allowCidrs?: string[];
}

function readJsonBody(req: IncomingMessage, maxBytes = 4096): Promise<unknown> {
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

function sendJson(res: ServerResponse, code: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": String(body.length) });
  res.end(body);
}

export class AgentServer {
  private server: https.Server;
  private allowCidrs: string[];

  constructor(private d: AgentServerDeps) {
    this.allowCidrs = d.allowCidrs ?? DEFAULT_AGENT_CIDRS;
    this.server = https.createServer({ cert: d.cert.certPem, key: d.cert.keyPem }, (req, res) => {
      void this.handle(req, res);
    });
    // Outlive the dashboard's 5s poll cadence to avoid keep-alive ECONNRESET races.
    this.server.keepAliveTimeout = 30_000;
    this.server.headersTimeout = 35_000;
  }

  listen(port: number, host = "0.0.0.0"): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const remoteIp = req.socket.remoteAddress ?? "";
    if (!isLoopbackIp(remoteIp) && !ipInCidrs(remoteIp, this.allowCidrs)) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }
    const keyHeader = req.headers["x-agent-key"];
    const key = Array.isArray(keyHeader) ? (keyHeader[0] ?? "") : (keyHeader ?? "");
    if (!key || !safeEqual(key, this.d.agentKey)) {
      sendJson(res, 403, { error: "invalid agent key" });
      return;
    }

    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/agent") {
      const { state } = this.d;
      const profiles = Object.fromEntries(
        Object.entries(state.config.machine.profiles).map(([k, p]) => [k, p.name]),
      );
      const activeProf = state.local.activeProfile
        ? state.config.machine.profiles[state.local.activeProfile]
        : undefined;
      const payload: Omit<AgentReport, "seenAt"> = {
        protocolVersion: AGENT_PROTOCOL_VERSION,
        version: DAEMON_VERSION,
        uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
        sentAt: Date.now(),
        name: state.config.machine.name,
        worker: activeProf?.worker ?? null,
        miner: state.local.miner,
        devFee: state.local.devFee,
        gpus: state.local.gpus,
        wallWatts: state.local.wallWatts,
        powerSource: state.local.powerSource,
        profiles,
        activeProfile: state.local.activeProfile,
        busy: state.busy,
        pausedUntil: state.pausedUntil,
        autoStopped: state.autoStopped,
        autoStopReason: state.autoStopReason,
        tune: this.d.autotune?.progress ?? null,
        alerts: state.alerts,
        userStopped: state.userStopped,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === "POST" && urlPath === "/control") {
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

      const actor = `agent:${this.d.state.config.machine.name}`;
      const action = body.action;
      let result: string;
      if (action === "stop") {
        result = this.d.processManager.control("stop", actor);
      } else if (action === "resume") {
        result = this.d.processManager.control("resume", actor);
      } else if (action === "start" && typeof body.profile === "string") {
        result = this.d.processManager.control({ start: body.profile }, actor);
      } else if (action === "pause") {
        const mins = typeof body.minutes === "number" ? body.minutes : 120;
        result = this.d.processManager.control({ pauseMinutes: mins }, actor);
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
      } else if (action === "tune-cancel") {
        if (!this.d.autotune) {
          sendJson(res, 400, { error: "autotune unavailable" });
          return;
        }
        result = this.d.autotune.cancel();
      } else {
        sendJson(res, 400, { error: "unknown control action" });
        return;
      }
      sendJson(res, 200, { result });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  }
}

export interface AgentPollerDeps {
  state: State;
  getSecrets: () => Secrets;
  pollIntervalMs?: number;
}

export class AgentPoller {
  private timer: NodeJS.Timeout | null = null;
  private pool = new PinnedAgentPool();
  /** Latest queued poll per agent. Polls of one agent never overlap, so results can't arrive out of order. */
  private inFlight = new Map<string, Promise<void>>();

  constructor(private d: AgentPollerDeps) {}

  start(): void {
    void this.pollAll();
    this.timer = setInterval(() => void this.pollAll(), this.d.pollIntervalMs ?? 5_000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.pool.destroy();
  }

  /**
   * Poll every configured agent. A scheduled poll joins one already running. `fresh` (after pairing
   * or a settings change) queues a new poll after it instead, using the config and keys as they are
   * then, so it never reuses a request made with the old address or key.
   */
  async pollAll(opts: { fresh?: boolean } = {}): Promise<void> {
    const activePoolKeys = new Set<string>();
    for (const ag of this.d.state.config.agents) {
      if (!ag.certFingerprint) continue;
      try {
        activePoolKeys.add(`${new URL(ag.url).origin}|${ag.certFingerprint.trim().toUpperCase()}`);
      } catch {
        /* invalid URL */
      }
    }
    this.pool.prune(activePoolKeys);
    await Promise.all(this.d.state.config.agents.map((ag) => this.queue(ag.name, opts.fresh ?? false)));
  }

  private queue(name: string, fresh: boolean): Promise<void> {
    const running = this.inFlight.get(name);
    if (running && !fresh) return running;
    const p = (running ?? Promise.resolve()).then(() => {
      const ag = this.d.state.config.agents.find((a) => a.name === name);
      return ag ? this.pollOne(ag) : undefined;
    });
    this.inFlight.set(name, p);
    p.finally(() => {
      if (this.inFlight.get(name) === p) this.inFlight.delete(name);
    }).catch(() => undefined); // the caller gets p itself; this cleanup chain must not reject unhandled
    return p;
  }

  private async pollOne(ag: Config["agents"][number]): Promise<void> {
    const key = this.d.getSecrets().agents?.[ag.name];
    if (!key || !ag.certFingerprint) return;
    try {
      const base = ag.url.replace(/\/+$/, "");
      const url = base.endsWith("/agent") ? base : `${base}/agent`;
      const t0 = Date.now();
      const report = await pinnedHttpsJson<Omit<AgentReport, "seenAt">>(url, {
        method: "GET",
        headers: { "X-Agent-Key": key },
        certFingerprint: ag.certFingerprint,
        timeoutMs: 4_000,
        pool: this.pool,
      });
      const t1 = Date.now();
      const pollLatencyMs = Math.max(0, t1 - t0);
      const clockSkewMs =
        typeof report.sentAt === "number" ? Math.round(t1 - report.sentAt - pollLatencyMs / 2) : undefined;
      this.d.state.agents.set(ag.name, {
        ...report,
        name: ag.name,
        pollLatencyMs,
        ...(clockSkewMs !== undefined ? { clockSkewMs } : {}),
        seenAt: t1,
      });
      this.d.state.changed();
    } catch {
      // Keep last report; snapshot() marks online=false after 30s stale.
    }
  }

  async control(agentName: string, body: AgentControlBody): Promise<string> {
    const ag = this.d.state.config.agents.find((a) => a.name === agentName);
    if (!ag) return `unknown agent "${agentName}"`;
    const key = this.d.getSecrets().agents?.[ag.name];
    if (!key) return `missing agent key in secrets.json for "${agentName}"`;
    if (!ag.certFingerprint) return `missing certFingerprint for "${agentName}"`;
    const base = ag.url.replace(/\/+$/, "").replace(/\/agent$/, "");
    try {
      const res = await pinnedHttpsJson<{ result: string }>(`${base}/control`, {
        method: "POST",
        headers: { "X-Agent-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        certFingerprint: ag.certFingerprint,
        timeoutMs: 8_000,
        pool: this.pool,
      });
      return res.result;
    } catch (e) {
      return `${agentName} not reachable (${(e as Error).message})`;
    }
  }
}
