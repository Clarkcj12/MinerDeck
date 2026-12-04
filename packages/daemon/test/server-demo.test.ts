import { existsSync } from "node:fs";
import http from "node:http";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { krig } from "@minerdeck/adapters";
import { hashPassword } from "../src/auth.js";
import { startDemo } from "../src/demo.js";
import { Ledger } from "../src/ledger.js";
import { ProcessManager, type ProcessOps } from "../src/process.js";
import { DashboardServer } from "../src/server.js";
import { State } from "../src/state.js";
import { testConfig } from "./helpers.js";

function req(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(opts.body ? { "Content-Length": String(Buffer.byteLength(opts.body)) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    r.on("error", reject);
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

describe("DashboardServer & demo mode", () => {
  it("serves state, history, CSV, SSE, and CSRF-protected controls in demo mode", async () => {
    const demo = await startDemo({ port: 0 });
    try {
      const auth = await req(demo.port, "/api/auth/status");
      expect(auth.status).toBe(200);
      const authJson = JSON.parse(auth.body) as { client: string; authenticated: boolean; csrfToken: string };
      expect(authJson.client).toBe("local");
      expect(authJson.authenticated).toBe(true);
      expect(authJson.csrfToken.length).toBeGreaterThan(10);

      const st = await req(demo.port, "/api/state");
      expect(st.status).toBe(200);
      const stJson = JSON.parse(st.body) as {
        machines: unknown[];
        ledger: { all: { amount: number; powerCost: number } };
        bill: { kwhPerDay: number };
      };
      expect(stJson.machines.length).toBeGreaterThanOrEqual(2);
      expect(stJson.ledger.all.amount).toBeGreaterThan(5);
      expect(typeof stJson.ledger.all.powerCost).toBe("number");
      expect(stJson.bill.kwhPerDay).toBeGreaterThan(1);

      const hist = await req(demo.port, "/api/history?hours=24");
      expect(hist.status).toBe(200);
      const histJson = JSON.parse(hist.body) as Record<string, unknown[]>;
      expect(Object.keys(histJson)).toContain("desktop-demo");

      const csv = await req(demo.port, "/api/export/payouts.csv");
      expect(csv.status).toBe(200);
      expect(csv.body.split("\n")[0]).toMatch(/^date_utc,asset,amount/);
      expect(csv.body.trim().split("\n").length).toBe(6);

      // SSE delivers an initial snapshot immediately
      const sseChunk = await new Promise<string>((resolve, reject) => {
        const r = http.get(`http://127.0.0.1:${demo.port}/api/events`, (res) => {
          res.once("data", (c: Buffer) => {
            r.destroy();
            resolve(c.toString("utf8"));
          });
        });
        r.on("error", reject);
      });
      expect(sseChunk).toMatch(/^data: \{/);

      // POST without CSRF -> 403
      const noCsrf = await req(demo.port, "/api/control", {
        method: "POST",
        body: JSON.stringify({ action: "pause", minutes: 60 }),
      });
      expect(noCsrf.status).toBe(403);

      // POST with bad Origin -> 403
      const badOrigin = await req(demo.port, "/api/control", {
        method: "POST",
        headers: { "X-CSRF-Token": authJson.csrfToken, Origin: "http://evil.example" },
        body: JSON.stringify({ action: "pause", minutes: 60 }),
      });
      expect(badOrigin.status).toBe(403);

      // POST with valid CSRF -> 200 and recorded in audit log
      const ok = await req(demo.port, "/api/control", {
        method: "POST",
        headers: {
          "X-CSRF-Token": authJson.csrfToken,
          Origin: `http://127.0.0.1:${demo.port}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "pause", minutes: 90 }),
      });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toEqual({ result: "pausing for 90 min" });

      await new Promise((r) => setTimeout(r, 20));
      const audit = await req(demo.port, "/api/audit");
      expect(JSON.parse(audit.body)[0]).toMatchObject({ actor: "local", action: "pause", detail: "90m" });

      // GET /api/config returns current config without secrets
      const cfgGet = await req(demo.port, "/api/config");
      expect(cfgGet.status).toBe(200);
      const cfgData = JSON.parse(cfgGet.body) as {
        config: {
          electricity: { pricePerKwh: number; heating?: { offsetFraction: number; months: number[] } };
        };
        agentKeysPresent: string[];
      };
      expect(cfgData.config.electricity.pricePerKwh).toBe(0.176);

      // PUT /api/config updates config live (with CSRF) and rejects invalid configs
      const badCfg = await req(demo.port, "/api/config", {
        method: "PUT",
        headers: {
          "X-CSRF-Token": authJson.csrfToken,
          Origin: `http://127.0.0.1:${demo.port}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ config: { version: 1 } }),
      });
      expect(badCfg.status).toBe(400);

      const updated = structuredClone(cfgData.config);
      updated.electricity.heating = { offsetFraction: 0.38, months: [11, 12, 1, 2, 3] };
      const goodCfg = await req(demo.port, "/api/config", {
        method: "PUT",
        headers: {
          "X-CSRF-Token": authJson.csrfToken,
          Origin: `http://127.0.0.1:${demo.port}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ config: updated }),
      });
      expect(goodCfg.status).toBe(200);
      expect(demo.state.config.electricity.heating?.offsetFraction).toBe(0.38);
    } finally {
      await demo.stop();
    }
  });

  it("serves built React static assets when webDistDir is present", async () => {
    const webDist = path.resolve(import.meta.dirname, "../../web/dist");
    if (!existsSync(path.join(webDist, "index.html"))) return;
    const demo = await startDemo({ port: 0, webDistDir: webDist });
    try {
      const idx = await req(demo.port, "/");
      expect(idx.status).toBe(200);
      expect(idx.headers["content-type"]).toContain("text/html");
      expect(idx.body).toContain('<div id="root"></div>');
    } finally {
      await demo.stop();
    }
  });

  it("refuses remoteAccess without a configured password hash, and enforces login cookie", async () => {
    const cfg = testConfig();
    cfg.server.remoteAccess.enabled = true;
    const state = new State(cfg);
    const ledger = new Ledger(":memory:");
    const noopOps: ProcessOps = {
      launch: async () => 1,
      list: async () => [],
      interrupt: async () => true,
      forceKill: async () => {},
      resetClocks: async () => {},
    };
    const pm = new ProcessManager({ state, ops: noopOps, miners: { krig }, sleep: async () => {} });

    const noPw = new DashboardServer({ state, ledger, processManager: pm, getSecrets: () => ({}) });
    await expect(noPw.listen(0, "127.0.0.1")).rejects.toThrow(/password/);
    await noPw.close();

    const hash = await hashPassword("super-secret-pass");
    const srv = new DashboardServer({
      state,
      ledger,
      processManager: pm,
      getSecrets: () => ({ passwordHash: hash }),
    });
    const port = await srv.listen(0, "127.0.0.1");
    try {
      const bad = await req(port, "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "wrong" }),
      });
      expect(bad.status).toBe(401);

      const good = await req(port, "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "super-secret-pass" }),
      });
      expect(good.status).toBe(200);
      const cookie = String(good.headers["set-cookie"]?.[0] ?? "");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
    } finally {
      await srv.close();
      ledger.close();
    }
  });

  const lanIp = Object.values(networkInterfaces())
    .flat()
    .find((e) => e && !e.internal && e.family === "IPv4")?.address;

  it.skipIf(!lanIp)("refuses settings changes from an authenticated remote session", async () => {
    const cfg = testConfig();
    cfg.server.remoteAccess.enabled = true;
    cfg.server.remoteAccess.allow = [`${lanIp}/32`];
    const state = new State(cfg);
    const ledger = new Ledger(":memory:");
    const noopOps: ProcessOps = {
      launch: async () => 1,
      list: async () => [],
      interrupt: async () => true,
      forceKill: async () => {},
      resetClocks: async () => {},
    };
    const pm = new ProcessManager({ state, ops: noopOps, miners: { krig }, sleep: async () => {} });
    let saved = 0;
    let keysSaved = 0;
    const srv = new DashboardServer({
      state,
      ledger,
      processManager: pm,
      getSecrets: () => ({ passwordHash: hash }),
      saveConfig: async () => {
        saved++;
      },
      updateAgentKeys: async () => {
        keysSaved++;
      },
    });
    const hash = await hashPassword("super-secret-pass");
    const port = await srv.listen(0, "0.0.0.0");
    const host = `${lanIp}:${port}`;
    const remote = (
      p: string,
      opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
    ) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const r = http.request(
          {
            hostname: lanIp,
            port,
            path: p,
            method: opts.method ?? "GET",
            headers: {
              Host: host,
              ...(opts.body ? { "Content-Length": String(Buffer.byteLength(opts.body)) } : {}),
              ...opts.headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        r.on("error", reject);
        if (opts.body) r.write(opts.body);
        r.end();
      });
    try {
      const login = await remote("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "super-secret-pass" }),
      });
      expect(login.status).toBe(200);
      const cookie = String(login.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
      const { csrfToken } = JSON.parse(login.body) as { csrfToken: string };

      const cfgRes = await remote("/api/config", { headers: { Cookie: cookie } });
      expect(cfgRes.status).toBe(200);
      expect(JSON.parse(cfgRes.body).canEdit).toBe(false);

      const before = JSON.stringify(state.config);
      const evil = structuredClone(state.config);
      for (const prof of Object.values(evil.machine.profiles)) prof.exePath = "/tmp/not-a-miner.exe";
      evil.server.remoteAccess.allow = ["0.0.0.0/0"];
      const put = await remote("/api/config", {
        method: "PUT",
        headers: { Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
        body: JSON.stringify({ config: evil, agentKeys: { laptop: "attacker-agent-key-123456" } }),
      });
      expect(put.status).toBe(403);
      expect(JSON.stringify(state.config)).toBe(before);
      expect(saved).toBe(0);
      expect(keysSaved).toBe(0);

      const pair = await remote("/api/pair/start", {
        method: "POST",
        headers: { Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "evil" }),
      });
      expect(pair.status).toBe(403);
    } finally {
      await srv.close();
      ledger.close();
    }
  });
});
