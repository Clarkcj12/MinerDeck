import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Config } from "@minerdeck/core";
import { SetupServer } from "../src/setup.js";
import { Store } from "../src/store.js";

function req(
  port: number,
  urlPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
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
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    r.on("error", reject);
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

describe("SetupServer", () => {
  it("validates, saves config + random ntfy topic, and triggers onConfigured", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minerdeck-setup-"));
    const store = new Store(dir);
    const configured: Config[] = [];
    const srv = new SetupServer({
      store,
      onConfigured: (cfg) => {
        configured.push(cfg);
      },
    });
    const port = await srv.listen(0);
    try {
      const auth = JSON.parse((await req(port, "/api/auth/status")).body) as {
        needsSetup: boolean;
        csrfToken: string;
      };
      expect(auth.needsSetup).toBe(true);

      const opts = JSON.parse((await req(port, "/api/setup/options")).body) as {
        miners: Array<{ id: string }>;
        pools: Array<{ id: string }>;
      };
      expect(opts.miners.map((m) => m.id)).toContain("krig");
      expect(opts.pools.map((p) => p.id)).toContain("kryptex");

      // Missing CSRF -> 403
      const noCsrf = await req(port, "/api/setup/config", { method: "POST", body: "{}" });
      expect(noCsrf.status).toBe(403);

      // Invalid config -> 400 with readable issues
      const bad = await req(port, "/api/setup/config", {
        method: "POST",
        headers: { "X-CSRF-Token": auth.csrfToken, "Content-Type": "application/json" },
        body: JSON.stringify({ config: { version: 1 } }),
      });
      expect(bad.status).toBe(400);
      expect((JSON.parse(bad.body) as { issues: string[] }).issues.length).toBeGreaterThan(0);

      // Valid config + enableNtfy -> 200, writes minerdeck.json + secrets.json
      const valid = {
        version: 1,
        coin: "pearl",
        currency: "USD",
        wallet: "prl1EXAMPLEWALLETxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        pool: { adapter: "kryptex" },
        electricity: { pricePerKwh: 0.176 },
        machine: {
          name: "desktop",
          autostartProfile: "default",
          profiles: {
            default: {
              name: "KRig",
              miner: "krig",
              exePath: "C:\\Mining\\krig-miner.exe",
              pool: { adapter: "kryptex", url: "stratum+ssl://prl.kryptex.network:8048" },
              worker: "rtx5070",
            },
          },
        },
      };
      const ok = await req(port, "/api/setup/config", {
        method: "POST",
        headers: {
          "X-CSRF-Token": auth.csrfToken,
          Origin: `http://127.0.0.1:${port}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ config: valid, enableNtfy: true }),
      });
      expect(ok.status).toBe(200);
      const okJson = JSON.parse(ok.body) as { ok: boolean; ntfyTopic: string };
      expect(okJson.ok).toBe(true);
      expect(okJson.ntfyTopic).toMatch(/^minerdeck-[0-9a-f]{24}$/);

      const savedCfg = await store.loadConfig();
      expect(savedCfg?.notifiers[0]).toMatchObject({ type: "ntfy", topicSecret: "ntfyTopic" });
      const savedSecrets = await store.loadSecrets();
      expect(savedSecrets.values?.ntfyTopic).toBe(okJson.ntfyTopic);

      await new Promise((r) => setTimeout(r, 200));
      expect(configured[0]?.machine.name).toBe("desktop");
    } finally {
      await srv.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
