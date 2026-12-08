/**
 * Real Windows integration: launch a stand-in "miner" through minerdeck-ctrlc, then stop it
 * with Ctrl+C and check it ran its clean-shutdown path. Skipped off Windows or when the helper
 * hasn't been built (`cargo build --release` in helper-win/).
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findHelper, windowsOps } from "../src/process.js";

const helper = process.platform === "win32" ? findHelper() : null;

describe.skipIf(!helper)("windowsOps (real helper)", () => {
  it("launches hidden with Ctrl+C enabled and stops cleanly", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minerdeck-proc-"));
    const script = path.join(dir, "fake-miner.mjs");
    const out = path.join(dir, "state.txt");
    await writeFile(
      script,
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(out)}, "running");
       process.on("SIGINT", () => { writeFileSync(${JSON.stringify(out)}, "graceful-shutdown"); process.exit(0); });
       setInterval(() => {}, 1000);`,
    );
    const ops = windowsOps(helper!);
    const pid = await ops.launch({ exe: process.execPath, args: [script], cwd: dir });
    try {
      for (let i = 0; i < 40 && !(await readFile(out, "utf8").catch(() => "")); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await readFile(out, "utf8")).toBe("running");
      expect(await ops.interrupt(pid)).toBe(true);
      for (let i = 0; i < 40 && (await readFile(out, "utf8")) === "running"; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await readFile(out, "utf8")).toBe("graceful-shutdown");
    } finally {
      await ops.forceKill(pid);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("lists matching processes via fast Win32 helper", async () => {
    const ops = windowsOps(helper!);
    const found = await ops.list([path.basename(process.execPath)]);
    expect(found.some((p) => p.pid === process.pid)).toBe(true);
  });

  it("holds keep-awake until stdin closes and exits cleanly with code 0", async () => {
    const child = spawn(helper!, ["keep-awake"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const out = await new Promise<string>((resolve, reject) => {
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        if (buf.includes("\n")) resolve(buf.trim());
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`exited early with code ${code}`)));
    });
    expect(out).toBe("ok");
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("exit", resolve);
      child.stdin.end();
    });
    expect(exitCode).toBe(0);
  });
});
