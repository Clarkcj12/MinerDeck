/**
 * The only place the daemon touches the network, files and child processes for adapters.
 * Adapters get these functions injected, so tests can replace them.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { open, stat } from "node:fs/promises";
import { NVIDIA_SMI_ARGS, parseNvidiaSmi } from "@minerdeck/adapters";
import type { GpuReading, GpuSensor, HttpGet } from "@minerdeck/core";

export const USER_AGENT = "MinerDeck/0.1";

export const httpGet: HttpGet = async (url, init) => {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...init?.headers },
    signal: AbortSignal.timeout(init?.timeoutMs ?? 10_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${new URL(url).host}`);
  return (await res.json()) as unknown;
};

export async function httpPost(url: string, body: string, headers: Record<string, string>): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    body,
    headers: { "User-Agent": USER_AGENT, ...headers },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${new URL(url).host}`);
}

/** Last `bytes` of a file, or null if it's missing or hasn't changed in `maxAgeSec`. */
export async function readTail(path: string, bytes: number, maxAgeSec: number): Promise<string | null> {
  try {
    const s = await stat(path);
    if (Date.now() - s.mtimeMs > maxAgeSec * 1000) return null;
    const fh = await open(path, "r");
    try {
      const len = Math.min(bytes, s.size);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, s.size - len);
      return buf.toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** Run a program (no shell) with a hard timeout; resolves stdout. */
export function exec(cmd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

/**
 * Persistent streaming `nvidia-smi -l <sec>` sensor: avoids spawning a new OS process every 2s.
 * Falls back cleanly to empty readings if nvidia-smi is not installed (ENOENT).
 */
export function createNvidiaSmiStreamSensor(intervalSec = 2): GpuSensor {
  let child: ChildProcess | null = null;
  let stopped = false;
  let unavailable = false;
  let restartTimer: NodeJS.Timeout | null = null;
  let backoffMs = 5_000;
  let lastReadingAt = 0;
  let buf = "";
  const latest = new Map<number, GpuReading>();

  const startChild = () => {
    if (stopped || unavailable || child) return;
    buf = "";
    latest.clear();
    try {
      const proc = spawn("nvidia-smi", [...NVIDIA_SMI_ARGS, "-l", String(intervalSec)], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      child = proc;
      proc.stdout?.setEncoding("utf8");
      proc.stdout?.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          for (const g of parseNvidiaSmi(line)) {
            latest.set(g.index, g);
            lastReadingAt = Date.now();
            backoffMs = 5_000;
          }
          nl = buf.indexOf("\n");
        }
      });
      proc.on("error", (err: NodeJS.ErrnoException) => {
        child = null;
        if (err.code === "ENOENT") {
          unavailable = true;
          return;
        }
        scheduleRestart();
      });
      proc.on("exit", () => {
        if (child === proc) child = null;
        if (!stopped && !unavailable) scheduleRestart();
      });
    } catch {
      unavailable = true;
    }
  };

  const scheduleRestart = () => {
    if (stopped || unavailable || restartTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 60_000);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      startChild();
    }, wait);
  };

  return {
    id: "nvidia-smi-stream",
    async read(): Promise<GpuReading[]> {
      if (stopped || unavailable) return [];
      if (!child) startChild();
      // Stale reading guard: if stream hasn't produced output in 15s, return empty.
      if (!lastReadingAt || Date.now() - lastReadingAt > 15_000) return [];
      return [...latest.values()].sort((a, b) => a.index - b.index);
    },
    stop(): void {
      stopped = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (child) {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        child = null;
      }
      latest.clear();
    },
  };
}
