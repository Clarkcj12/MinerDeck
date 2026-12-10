/**
 * First-run localhost-only Setup server: shown automatically when no minerdeck.json exists yet.
 * Validates through @minerdeck/core's parseConfig(), writes minerdeck.json + optional ntfy topic
 * in secrets.json, and hands control back to the caller to start the full dashboard.
 */
import { miners, pools } from "@minerdeck/adapters";
import { ConfigError, parseConfig, type Config } from "@minerdeck/core";
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { hostAllowed, isLoopbackIp, originAllowed, safeEqual } from "./auth.js";
import { getEmbeddedWebAsset, normalizeAssetRelPath, type WebAssetReader } from "./sea.js";
import type { Store } from "./store.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

export interface SetupServerDeps {
  store: Store;
  webDistDir?: string;
  /** Override embedded SEA web-asset lookup (defaults to node:sea assets). */
  webAssetReader?: WebAssetReader;
  onConfigured?: (config: Config) => void;
}

function sendJson(res: ServerResponse, code: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<unknown> {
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

function safeHostname(): string {
  const clean = hostname()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean.slice(0, 32) || "rig-1";
}

export class SetupServer {
  private server: http.Server;
  private csrf = randomBytes(24).toString("base64url");
  private boundPort = 0;

  constructor(private d: SetupServerDeps) {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  listen(port = 8420): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", reject);
        this.boundPort = (this.server.address() as AddressInfo).port;
        resolve(this.boundPort);
      });
    });
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const remoteIp = req.socket.remoteAddress ?? "";
    const hostHdr = req.headers.host;
    if (!isLoopbackIp(remoteIp) || !hostAllowed(hostHdr, "local", this.boundPort || 8420, [])) {
      sendJson(res, 403, { error: "setup is localhost-only" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${hostHdr ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/api/auth/status") {
      sendJson(res, 200, {
        client: "local",
        remoteAccess: false,
        authenticated: true,
        needsPassword: false,
        needsSetup: true,
        csrfToken: this.csrf,
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/setup/options") {
      sendJson(res, 200, {
        defaultMachineName: safeHostname(),
        configPath: this.d.store.configPath,
        miners: Object.values(miners).map((m) => ({ id: m.id, displayName: m.displayName })),
        pools: Object.values(pools).map((p) => ({ id: p.id, displayName: p.displayName, coins: p.coins })),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/setup/config") {
      const csrfHdr = req.headers["x-csrf-token"];
      const csrf = Array.isArray(csrfHdr) ? (csrfHdr[0] ?? "") : (csrfHdr ?? "");
      if (!originAllowed(req.headers.origin, hostHdr) || !safeEqual(csrf, this.csrf)) {
        sendJson(res, 403, { error: "invalid csrf or origin" });
        return;
      }

      let raw: Record<string, unknown>;
      try {
        const parsed = await readJsonBody(req);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendJson(res, 400, { error: "expected JSON object" });
          return;
        }
        raw = parsed as Record<string, unknown>;
      } catch (e) {
        sendJson(res, 400, { error: (e as Error).message });
        return;
      }

      const enableNtfy = raw.enableNtfy === true;
      const candidate = raw.config ?? raw;
      let cfg: Config;
      try {
        cfg = parseConfig(candidate);
      } catch (e) {
        const issues = e instanceof ConfigError ? e.issues : [(e as Error).message];
        sendJson(res, 400, { error: "Invalid configuration", issues });
        return;
      }

      let ntfyTopic: string | null = null;
      if (enableNtfy) {
        ntfyTopic = `minerdeck-${randomBytes(12).toString("hex")}`;
        if (!cfg.notifiers.some((n) => n.type === "ntfy")) {
          cfg = parseConfig({
            ...cfg,
            notifiers: [
              ...cfg.notifiers,
              { type: "ntfy", server: "https://ntfy.sh", topicSecret: "ntfyTopic" },
            ],
          });
        }
        await this.d.store.updateSecrets((s) => {
          s.values = { ...s.values, ntfyTopic: ntfyTopic! };
        });
      }

      await this.d.store.saveConfig(cfg);
      sendJson(res, 200, { ok: true, configPath: this.d.store.configPath, ntfyTopic });
      // Allow the HTTP response to flush before handing off to the main dashboard server
      setTimeout(() => this.d.onConfigured?.(cfg), 150);
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "setup required" });
      return;
    }

    await this.serveStatic(res, pathname);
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
            /* fallback */
          }
        }
      }
    }
    const readAsset = this.d.webAssetReader ?? getEmbeddedWebAsset;
    const norm = normalizeAssetRelPath(pathname === "/" ? "index.html" : pathname);
    const assetCandidates = norm && norm !== "index.html" ? [norm, "index.html"] : ["index.html"];
    for (const rel of assetCandidates) {
      const buf = readAsset(rel);
      if (!buf) continue;
      const ext = path.extname(rel).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Content-Length": String(buf.length),
      });
      res.end(buf);
      return;
    }
    const html = Buffer.from(
      `<!doctype html><meta charset="utf-8"><title>MinerDeck Setup</title>
<body style="font:14px/1.5 system-ui;background:#0f1115;color:#e6e8ee;padding:24px">
<h1>MinerDeck First-Run Setup</h1>
<p>Build <code>packages/web</code> or POST a valid config to <code>/api/setup/config</code>.</p>
</body>`,
      "utf8",
    );
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": String(html.length) });
    res.end(html);
  }
}
