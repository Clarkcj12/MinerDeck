/**
 * The only place the daemon touches the network, files and child processes for adapters.
 * Adapters get these functions injected, so tests can replace them.
 */
import { execFile } from "node:child_process";
import { open, stat } from "node:fs/promises";
import type { HttpGet } from "@minerdeck/core";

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
