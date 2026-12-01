/**
 * Starting and stopping miners.
 *
 * Stop order (lessons from the MineDash prototype):
 *   1. Ctrl+C (Windows, via minerdeck-ctrlc) / SIGINT (Linux) → the miner restores its clocks
 *   2. wait up to 20 s
 *   3. force-kill, then a *time-limited* clock reset (nvidia-smi -rgc/-rmc)
 * Never run a miner's own reset command (bzminer --oc-reset hangs when run detached).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Config, LaunchSpec, MinerAdapter } from "@minerdeck/core";
import { exec } from "./io.js";
import type { State } from "./state.js";

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
}

export interface ProcessOps {
  launch(spec: LaunchSpec): Promise<number>;
  list(names: string[]): Promise<ProcInfo[]>;
  interrupt(pid: number): Promise<boolean>;
  forceKill(pid: number): Promise<void>;
  resetClocks(): Promise<void>;
}

/** Top-level processes only: bzminer runs launcher → watchdog → worker under one name. */
export function roots(procs: ProcInfo[]): ProcInfo[] {
  const pids = new Set(procs.map((p) => p.pid));
  return procs.filter((p) => !pids.has(p.ppid));
}

async function resetNvidiaClocks(): Promise<void> {
  for (const flag of ["-rgc", "-rmc"]) await exec("nvidia-smi", [flag], 15_000).catch(() => undefined);
}

/** Locate minerdeck-ctrlc.exe: next to the executable (releases) or the dev build. */
export function findHelper(): string | null {
  const candidates = [
    path.join(path.dirname(process.execPath), "minerdeck-ctrlc.exe"),
    path.resolve(import.meta.dirname, "../../../helper-win/target/release/minerdeck-ctrlc.exe"),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

export function windowsOps(helper: string): ProcessOps {
  return {
    async launch(spec) {
      const out = await exec(helper, ["launch", spec.exe, ...spec.args], 20_000);
      const pid = Number(out.trim());
      if (!Number.isInteger(pid) || pid <= 0) throw new Error(`launch failed: ${out.trim() || "no PID"}`);
      return pid;
    },
    async list(names) {
      const filter = names.map((n) => `Name='${n.replace(/'/g, "")}'`).join(" or ");
      const out = await exec(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }`,
        ],
        20_000,
      ).catch(() => "");
      return out
        .split(/\r?\n/)
        .map((l) => l.trim().split(" "))
        .filter((f) => f.length >= 3)
        .map(([pid, ppid, ...name]) => ({ pid: Number(pid), ppid: Number(ppid), name: name.join(" ") }));
    },
    async interrupt(pid) {
      return exec(helper, ["stop", String(pid)], 15_000).then(
        () => true,
        () => false,
      );
    },
    async forceKill(pid) {
      await exec("taskkill", ["/T", "/F", "/PID", String(pid)], 15_000).catch(() => undefined);
    },
    resetClocks: resetNvidiaClocks,
  };
}

export function posixOps(): ProcessOps {
  return {
    async launch(spec) {
      const child = spawn(spec.exe, spec.args, { cwd: spec.cwd, detached: true, stdio: "ignore" });
      if (!child.pid) throw new Error(`launch failed: ${spec.exe}`);
      child.unref();
      return child.pid;
    },
    async list(names) {
      const out = await exec("ps", ["-eo", "pid=,ppid=,comm="]).catch(() => "");
      return out
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .filter((f) => f.length >= 3 && names.includes(f.slice(2).join(" ")))
        .map(([pid, ppid, ...name]) => ({ pid: Number(pid), ppid: Number(ppid), name: name.join(" ") }));
    },
    async interrupt(pid) {
      try {
        process.kill(pid, "SIGINT");
        return true;
      } catch {
        return false;
      }
    },
    async forceKill(pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    },
    resetClocks: resetNvidiaClocks,
  };
}

export interface ManagerDeps {
  state: State;
  ops: ProcessOps;
  miners: Record<string, MinerAdapter>;
  audit?: (actor: string, action: string, detail: string, result: string) => void;
  sleep?: (ms: number) => Promise<void>;
  stopTimeoutMs?: number;
}

export class ProcessManager {
  private sleep: (ms: number) => Promise<void>;
  constructor(private d: ManagerDeps) {
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private get config(): Config {
    return this.d.state.config;
  }

  private processNames(): string[] {
    return [...new Set(Object.values(this.d.miners).flatMap((m) => m.processNames))];
  }

  async running(): Promise<ProcInfo[]> {
    return roots(await this.d.ops.list(this.processNames()));
  }

  /** Gracefully stop every miner on this machine. Returns false if one couldn't be closed. */
  async stopAll(): Promise<boolean> {
    const { state, ops } = this.d;
    const found = await this.running();
    if (!found.length) return true;
    state.log("stopping miner (Ctrl+C)…");
    for (const p of found) await ops.interrupt(p.pid);
    const deadline = this.d.stopTimeoutMs ?? 20_000;
    for (let waited = 0; waited < deadline; waited += 500) {
      await this.sleep(500);
      if (!(await this.running()).length) {
        state.log("miner stopped cleanly and restored its GPU settings");
        return true;
      }
    }
    state.log("miner didn't stop in time — force-closing it");
    for (const p of await this.running()) await ops.forceKill(p.pid);
    await this.sleep(2000);
    await ops.resetClocks();
    if ((await this.running()).length) {
      state.log("couldn't close the miner — close it by hand");
      return false;
    }
    state.log("miner force-closed; clock locks cleared");
    return true;
  }

  /** Stop whatever runs, then start a configured profile. */
  async start(
    key: string,
    overrideClocks?: NonNullable<Config["machine"]["profiles"][string]["clocks"]>,
  ): Promise<void> {
    const p = this.config.machine.profiles[key];
    if (!p) throw new Error(`no profile "${key}"`);
    const adapter = this.d.miners[p.miner];
    if (!adapter) throw new Error(`no miner adapter "${p.miner}"`);
    if (!(await this.stopAll())) throw new Error("previous miner is still running");
    const clocks = overrideClocks ?? p.clocks;
    const spec = adapter.launch({
      exePath: p.exePath,
      pool: p.pool,
      wallet: this.config.wallet,
      worker: p.worker,
      coin: this.config.coin,
      apiPort: p.apiPort,
      ...(clocks ? { clocks } : {}),
      extraArgs: p.extraArgs,
    });
    const pid = await this.d.ops.launch(spec);
    this.d.state.local.activeProfile = key;
    this.d.state.log(`started "${p.name}" (pid ${pid})`);
  }

  /**
   * Validate, then run in the background so callers never hang. `actor` is "local", "remote",
   * "watchdog", "autotune" or "agent:<name>" — recorded in the audit log.
   */
  control(action: "stop" | { start: string }, actor: string): string {
    const { state } = this.d;
    if (action !== "stop" && !(action.start in this.config.machine.profiles))
      return `no profile "${action.start}"`;
    if (state.busy) return `busy: ${state.busy}`;
    const label =
      action === "stop"
        ? "stopping miner"
        : `switching to "${this.config.machine.profiles[action.start]!.name}"`;
    state.busy = label;
    if (actor !== "watchdog" && actor !== "autotune") state.userStopped = action === "stop";
    state.changed();
    void (async () => {
      let result = "ok";
      try {
        if (action === "stop") await this.stopAll();
        else await this.start(action.start);
      } catch (e) {
        result = (e as Error).message;
        state.log(`control failed: ${result}`);
      } finally {
        state.busy = null;
        state.changed();
        this.d.audit?.(
          actor,
          action === "stop" ? "stop" : "start",
          action === "stop" ? "" : action.start,
          result,
        );
      }
    })();
    return "working";
  }
}

export function defaultOps(): ProcessOps {
  if (process.platform !== "win32") return posixOps();
  const helper = findHelper();
  if (!helper) throw new Error("minerdeck-ctrlc.exe not found next to minerdeck.exe");
  return windowsOps(helper);
}
