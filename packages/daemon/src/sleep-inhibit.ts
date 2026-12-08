/**
 * Cross-platform OS idle-sleep prevention (allows the display to turn off normally):
 *   - Windows: spawns `minerdeck-ctrlc.exe keep-awake` (calls SetThreadExecutionState with
 *     ES_CONTINUOUS | ES_SYSTEM_REQUIRED and holds until stdin closes). Falls back to a hidden
 *     PowerShell worker if the helper binary is missing or predates `keep-awake` (exit code 64).
 *   - Linux:   spawns `systemd-inhibit --what=idle:sleep --who=MinerDeck --why="Mining active" --mode=block cat`
 *   - macOS:   spawns `caffeinate -i -w <pid>`
 *
 * Because each backend ties its lifetime to an open stdin pipe (or parent PID on macOS), the OS
 * sleep lock is released automatically even if MinerDeck crashes or is killed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { findHelper } from "./process.js";
import type { State } from "./state.js";

export type PreventSleepMode = "mining" | "always" | "off";

export interface SleepLock {
  release(): void;
}

export interface SleepInhibitorDeps {
  state: State;
  tuning?: () => boolean;
  /** Override lock factory for tests. Returning null indicates unsupported environment. */
  acquire?: (onUnexpectedExit: () => void) => SleepLock | null;
  /** Delay (ms) before releasing the lock on unexpected miner-reading blips (default 30 s). */
  releaseGraceMs?: number;
  now?: () => number;
}

const POWERSHELL_KEEP_AWAKE = [
  '$sig = "[DllImport(\\"kernel32.dll\\")] public static extern uint SetThreadExecutionState(uint esFlags);"',
  '$k32 = Add-Type -MemberDefinition $sig -Name "MinerDeckWake" -Namespace "Win32" -PassThru',
  "if ($k32::SetThreadExecutionState(0x80000001) -eq 0) { exit 6 }",
  "[Console]::Out.WriteLine('ok'); [Console]::Out.Flush()",
  "while ($null -ne [Console]::In.ReadLine()) {}",
  "[void]$k32::SetThreadExecutionState(0x80000000)",
].join("; ");

function spawnPipeLock(
  cmd: string,
  args: string[],
  onExit: (code: number | null, err?: NodeJS.ErrnoException) => void,
): SleepLock {
  let child: ChildProcess | null = null;
  let released = false;
  try {
    const proc = spawn(cmd, args, {
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    child = proc;
    proc.stdin?.on("error", () => undefined);
    proc.on("error", (err: NodeJS.ErrnoException) => {
      if (child === proc) child = null;
      if (!released) onExit(null, err);
    });
    proc.on("exit", (code) => {
      if (child === proc) child = null;
      if (!released) onExit(code);
    });
  } catch (err) {
    queueMicrotask(() => {
      if (!released) onExit(null, err as NodeJS.ErrnoException);
    });
  }
  return {
    release() {
      if (released) return;
      released = true;
      const proc = child;
      child = null;
      if (!proc) return;
      try {
        proc.stdin?.end();
      } catch {
        /* ignore */
      }
      // Give the child a moment to exit cleanly on stdin EOF, then force-kill if still alive.
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && !proc.killed) proc.kill();
        } catch {
          /* ignore */
        }
      }, 1500);
      killTimer.unref();
    },
  };
}

/** Default OS-specific sleep-lock factory. */
export function createDefaultSleepAcquirer(
  plat: NodeJS.Platform = process.platform,
  helperPath: string | null = plat === "win32" ? findHelper() : null,
): (onUnexpectedExit: () => void) => SleepLock | null {
  let unavailable = false;
  let usePowershellFallback = plat === "win32" && !helperPath;

  return (onUnexpectedExit: () => void): SleepLock | null => {
    if (unavailable) return null;

    if (plat === "win32") {
      if (helperPath && !usePowershellFallback) {
        return spawnPipeLock(helperPath, ["keep-awake"], (code, err) => {
          // Older minerdeck-ctrlc.exe exits 64 (bad usage) for unknown subcommands; switch to PowerShell.
          if (code === 64 || err?.code === "ENOENT") {
            usePowershellFallback = true;
          }
          onUnexpectedExit();
        });
      }
      return spawnPipeLock(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", POWERSHELL_KEEP_AWAKE],
        (_code, err) => {
          if (err?.code === "ENOENT") unavailable = true;
          onUnexpectedExit();
        },
      );
    }

    if (plat === "linux") {
      return spawnPipeLock(
        "systemd-inhibit",
        ["--what=idle:sleep", "--who=MinerDeck", "--why=Mining active", "--mode=block", "cat"],
        (_code, err) => {
          if (err?.code === "ENOENT") unavailable = true;
          onUnexpectedExit();
        },
      );
    }

    if (plat === "darwin") {
      return spawnPipeLock("caffeinate", ["-i", "-w", String(process.pid)], (_code, err) => {
        if (err?.code === "ENOENT") unavailable = true;
        onUnexpectedExit();
      });
    }

    unavailable = true;
    return null;
  };
}

export class SleepInhibitor {
  private lock: SleepLock | null = null;
  private lockAcquiredAt = 0;
  private idleSince: number | null = null;
  private nextRetryAt = 0;
  private retryBackoffMs = 5_000;
  private acquireFn: (onUnexpectedExit: () => void) => SleepLock | null;
  private releaseGraceMs: number;
  private stopped = false;

  constructor(private d: SleepInhibitorDeps) {
    this.acquireFn = d.acquire ?? createDefaultSleepAcquirer();
    this.releaseGraceMs = d.releaseGraceMs ?? 30_000;
  }

  get active(): boolean {
    return this.lock !== null;
  }

  private get now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private wantsLock(now: number): { want: boolean; immediateRelease: boolean } {
    const mode: PreventSleepMode = this.d.state.config.machine.preventSleep ?? "mining";
    if (mode === "off") return { want: false, immediateRelease: true };
    if (mode === "always") return { want: true, immediateRelease: false };
    const s = this.d.state;
    const miningActive = s.local.miner != null || s.busy != null || Boolean(this.d.tuning?.());
    if (miningActive) return { want: true, immediateRelease: false };
    const intentionallyIdle =
      s.userStopped || s.autoStopped || (s.pausedUntil != null && s.pausedUntil > now);
    return { want: false, immediateRelease: intentionallyIdle };
  }

  tick(now = this.now): void {
    if (this.stopped) return;
    const { want, immediateRelease } = this.wantsLock(now);

    if (want) {
      this.idleSince = null;
      if (!this.lock && now >= this.nextRetryAt) {
        let acquired: SleepLock | null = null;
        let exited = false;
        acquired = this.acquireFn(() => {
          exited = true;
          if (acquired && this.lock === acquired) {
            this.lock = null;
            const livedMs = this.now - this.lockAcquiredAt;
            if (livedMs >= 10_000) this.retryBackoffMs = 5_000;
            this.nextRetryAt = this.now + this.retryBackoffMs;
            this.retryBackoffMs = Math.min(this.retryBackoffMs * 2, 60_000);
          }
        });
        if (acquired && !exited) {
          this.lock = acquired;
          this.lockAcquiredAt = now;
          this.d.state.log("sleep prevention enabled");
        }
      }
      return;
    }

    if (!this.lock) {
      this.idleSince = null;
      return;
    }

    if (immediateRelease) {
      this.releaseLock("sleep prevention released");
      return;
    }

    this.idleSince ??= now;
    if (now - this.idleSince >= this.releaseGraceMs) {
      this.releaseLock("sleep prevention released");
    }
  }

  stop(): void {
    this.stopped = true;
    this.releaseLock();
  }

  private releaseLock(logMsg?: string): void {
    this.idleSince = null;
    if (!this.lock) return;
    const cur = this.lock;
    this.lock = null;
    cur.release();
    if (logMsg) this.d.state.log(logMsg);
  }
}
