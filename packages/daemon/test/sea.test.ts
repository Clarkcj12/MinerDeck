import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { miners } from "@minerdeck/adapters";
import { Ledger } from "../src/ledger.js";
import { PairingManager } from "../src/pairing.js";
import { ProcessManager, type ProcessOps } from "../src/process.js";
import { normalizeAssetRelPath, type WebAssetReader } from "../src/sea.js";
import { DashboardServer } from "../src/server.js";
import { buildServiceArgs, installService } from "../src/service.js";
import { SetupServer } from "../src/setup.js";
import { State } from "../src/state.js";
import { Store } from "../src/store.js";
import { testConfig } from "./helpers.js";

const noopOps: ProcessOps = {
  launch: async () => 123,
  list: async () => [],
  interrupt: async () => true,
  forceKill: async () => {},
  resetClocks: async () => {},
};

describe("Node SEA standalone binary support", () => {
  it("normalizes asset paths and rejects traversal", () => {
    expect(normalizeAssetRelPath("/")).toBe("index.html");
    expect(normalizeAssetRelPath("/assets/app.js")).toBe("assets/app.js");
    expect(normalizeAssetRelPath("\\manifest.webmanifest")).toBe("manifest.webmanifest");
    expect(normalizeAssetRelPath("../secrets.json")).toBeNull();
    expect(normalizeAssetRelPath("assets/../../etc/passwd")).toBeNull();
    expect(normalizeAssetRelPath("./index.html")).toBeNull();
  });

  it("serves embedded web assets from DashboardServer with ETag, immutable cache, and SPA fallback", async () => {
    const assets: Record<string, Buffer> = {
      "index.html": Buffer.from("<!doctype html><title>Embedded MinerDeck</title>", "utf8"),
      "manifest.webmanifest": Buffer.from('{"name":"MinerDeck"}', "utf8"),
      "assets/index-abc.js": Buffer.from("console.log('minerdeck');".repeat(80), "utf8"),
    };
    const webAssetReader: WebAssetReader = (rel) => assets[rel] ?? null;

    const state = new State(testConfig());
    const ledger = new Ledger(":memory:");
    const pm = new ProcessManager({ state, ops: noopOps, miners, sleep: async () => {} });
    const srv = new DashboardServer({
      state,
      ledger,
      processManager: pm,
      getSecrets: () => ({}),
      webAssetReader,
    });
    const port = await srv.listen(0, "127.0.0.1");
    try {
      const rIdx = await fetch(`http://127.0.0.1:${port}/`);
      expect(rIdx.status).toBe(200);
      expect(await rIdx.text()).toContain("Embedded MinerDeck");
      const etag = rIdx.headers.get("etag");
      expect(etag).toBeTruthy();

      // 304 on matching ETag
      const r304 = await fetch(`http://127.0.0.1:${port}/`, { headers: { "if-none-match": etag! } });
      expect(r304.status).toBe(304);

      // Immutable cache + gzip for assets/*
      const rJs = await fetch(`http://127.0.0.1:${port}/assets/index-abc.js`);
      expect(rJs.status).toBe(200);
      expect(rJs.headers.get("cache-control")).toContain("immutable");
      expect(rJs.headers.get("content-type")).toContain("text/javascript");

      // Manifest MIME type
      const rMan = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`);
      expect(rMan.status).toBe(200);
      expect(rMan.headers.get("content-type")).toContain("application/manifest+json");

      // SPA fallback for unknown route
      const rSpa = await fetch(`http://127.0.0.1:${port}/rigs/laptop`);
      expect(rSpa.status).toBe(200);
      expect(await rSpa.text()).toContain("Embedded MinerDeck");
    } finally {
      await srv.close();
      ledger.close();
    }
  });

  it("serves embedded web assets from SetupServer", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "md-setup-sea-"));
    try {
      const store = new Store(dir);
      const srv = new SetupServer({
        store,
        webAssetReader: (rel) =>
          rel === "index.html" ? Buffer.from("<!doctype html><h1>Embedded Setup</h1>") : null,
      });
      const port = await srv.listen(0);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("Embedded Setup");
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits scriptPath in service installer when running as a standalone SEA binary", async () => {
    expect(buildServiceArgs({ mode: "dashboard", isStandalone: true, scriptPath: "/ignored.js" })).toEqual(
      [],
    );
    expect(
      buildServiceArgs({ mode: "agent", isStandalone: true, scriptPath: "/ignored.js", port: 8421 }),
    ).toEqual(["agent", "--port", "8421"]);

    const win = await installService({
      mode: "agent",
      isStandalone: true,
      nodePath: "C:\\MinerDeck\\minerdeck.exe",
      osPlatform: "win32",
      dryRun: true,
    });
    expect(win.preview).toContain("<Command>C:\\MinerDeck\\minerdeck.exe</Command>");
    expect(win.preview).toContain("<Arguments>agent</Arguments>");

    const lin = await installService({
      mode: "dashboard",
      isStandalone: true,
      nodePath: "/opt/minerdeck/minerdeck",
      osPlatform: "linux",
      dryRun: true,
    });
    expect(lin.preview).toContain("ExecStart=/opt/minerdeck/minerdeck\n");
  });

  it("pairs rigs using standalone minerdeck.exe / minerdeck binaries without requiring Node.js", async () => {
    const relDir = mkdtempSync(path.join(tmpdir(), "md-pair-sea-"));
    try {
      writeFileSync(path.join(relDir, "minerdeck.exe"), "FAKE-WIN-SEA-BINARY");
      writeFileSync(path.join(relDir, "minerdeck-ctrlc.exe"), "FAKE-CTRLC-HELPER");
      writeFileSync(path.join(relDir, "minerdeck"), "FAKE-LINUX-SEA-BINARY");

      const state = new State(testConfig());
      const pm = new PairingManager({ state, releaseDir: relDir });
      try {
        const st = await pm.start("laptop", 0);
        const psUrl = st.commands[0]!.command.match(/http:\/\/\S+/)![0]!;
        const shUrl = st.linuxCommands![0]!.command.match(/http:\/\/\S+/)![0]!;

        const psRes = await fetch(psUrl);
        expect(psRes.status).toBe(200);
        const psText = await psRes.text();
        expect(psText).toContain("/files/minerdeck.exe");
        expect(psText).toContain("/files/minerdeck-ctrlc.exe");
        expect(psText).not.toContain("Node.js is required");
        expect(psText).toContain("minerdeck.exe agent");

        const shRes = await fetch(shUrl);
        expect(shRes.status).toBe(200);
        const shText = await shRes.text();
        expect(shText).toContain("/files/minerdeck");
        expect(shText).toContain('chmod +x "$DIR/minerdeck"');
        expect(shText).not.toContain("Node.js is required");

        // Download standalone Windows binary directly from pairing server
        const tokenBase = psUrl.replace(/\/p\/([^/]+)$/, "/pair/$1");
        const binRes = await fetch(`${tokenBase}/files/minerdeck.exe`);
        expect(binRes.status).toBe(200);
        expect(await binRes.text()).toBe("FAKE-WIN-SEA-BINARY");
      } finally {
        await pm.cancel();
      }
    } finally {
      rmSync(relDir, { recursive: true, force: true });
    }
  });
});
