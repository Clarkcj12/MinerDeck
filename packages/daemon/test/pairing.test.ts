import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PairingManager } from "../src/pairing.js";
import { State } from "../src/state.js";
import { generateSelfSignedCert } from "../src/tls.js";
import { testConfig } from "./helpers.js";

function httpReq(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const r = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? "GET",
        headers: {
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

describe("PairingManager", () => {
  it("serves install script & artifacts, registers the paired rig once, and shuts down", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minerdeck-pair-"));
    await writeFile(path.join(dir, "minerdeck.cjs"), "// fake bundle", "utf8");
    await writeFile(path.join(dir, "minerdeck-ctrlc.exe"), "MZ", "utf8");

    const state = new State(testConfig());
    const savedKeys: Record<string, string> = {};
    let pairedEvent: [string, string] | null = null;
    const pm = new PairingManager({
      state,
      releaseDir: dir,
      updateAgentKeys: async (k) => {
        Object.assign(savedKeys, k);
      },
      onPaired: (name, url) => {
        pairedEvent = [name, url];
      },
    });

    try {
      const st = await pm.start("laptop", 0);
      expect(st.active).toBe(true);
      expect(st.commands.length).toBeGreaterThan(0);

      // Extract port & short pairing code from generated command
      const m = st.commands[0]!.command.match(/http:\/\/[^:]+:(\d+)\/p\/([a-z0-9-]+)/i);
      expect(m).not.toBeNull();
      const [, port, code] = m!;
      expect(code).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}$/i);
      const base = `http://127.0.0.1:${port}/pair/${code}`;

      // Wrong code -> 403
      const wrong = await httpReq(`http://127.0.0.1:${port}/p/zzzz-zzzz`);
      expect(wrong.status).toBe(403);

      // Valid short URL (case-insensitive & without hyphen) serves install.ps1
      const ps = await httpReq(`http://127.0.0.1:${port}/p/${code!.replace("-", "").toUpperCase()}`);
      expect(ps.status).toBe(200);
      expect(ps.body).toContain("minerdeck.cjs");
      expect(ps.body).toContain("agent --init");
      expect(ps.body).toContain("laptop");

      const bundle = await httpReq(`${base}/files/minerdeck.cjs`);
      expect(bundle.status).toBe(200);
      expect(bundle.body).toBe("// fake bundle");

      // Invalid registration payload -> 400
      const badReg = await httpReq(`${base}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "laptop",
          url: "http://not-https",
          certFingerprint: "bad",
          agentKey: "short",
        }),
      });
      expect(badReg.status).toBe(400);

      // Valid registration -> 200, updates state.config.agents + secrets, closes server
      const cert = generateSelfSignedCert("laptop");
      const okReg = await httpReq(`${base}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "laptop",
          url: "https://100.80.1.9:8421",
          certFingerprint: cert.fingerprint256,
          agentKey: "super-secret-laptop-agent-key-1234",
        }),
      });
      expect(okReg.status).toBe(200);
      expect(state.config.agents).toContainEqual({
        name: "laptop",
        url: "https://100.80.1.9:8421",
        certFingerprint: cert.fingerprint256,
      });
      expect(savedKeys.laptop).toBe("super-secret-laptop-agent-key-1234");
      expect(pairedEvent).toEqual(["laptop", "https://100.80.1.9:8421"]);

      await new Promise((r) => setTimeout(r, 250));
      expect(pm.status().active).toBe(false);
      expect(pm.status().paired).toBe(true);
    } finally {
      await pm.cancel();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
