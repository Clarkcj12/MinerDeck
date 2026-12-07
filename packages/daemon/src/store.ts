/**
 * Config + secrets on disk.
 *   <dataDir>/minerdeck.json  — shareable settings (validated by @minerdeck/core)
 *   <dataDir>/secrets.json    — agent keys, notifier topics, password hash (mode 0600 on POSIX)
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import path from "node:path";
import { parseConfig, type Config } from "@minerdeck/core";

export interface Secrets {
  /** scrypt hash for remote access: "scrypt$N$r$p$salt$hash" (base64). */
  passwordHash?: string;
  /** Key this machine's agent accepts (when running `minerdeck agent`). */
  agentKey?: string;
  /** Keys for agents this dashboard talks to, by agent name. */
  agents?: Record<string, string>;
  /** SHA-256 (hex) of the bearer token a remote Prometheus sends to /metrics (`minerdeck metrics-token`). */
  metricsTokenHash?: string;
  /** Named values referenced from the config, e.g. ntfyTopic. */
  values?: Record<string, string>;
}

export function defaultDataDir(): string {
  if (platform() === "win32")
    return path.join(process.env.APPDATA ?? path.join(homedir(), "AppData", "Roaming"), "MinerDeck");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"), "minerdeck");
}

async function writeAtomic(file: string, data: string, secret = false): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data, { encoding: "utf8", mode: secret ? 0o600 : 0o644 });
    // Apply restrictive permissions BEFORE rename so the final rename is the sole atomic commit
    // (a chmod failure cannot strand a newly persisted secret or leave the target world-readable).
    if (secret && platform() !== "win32") await chmod(tmp, 0o600);
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, file);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if ((code === "EPERM" || code === "EBUSY") && attempt < 3) {
          await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/** Acquire a cross-process lockfile around secrets read-modify-write, breaking stale locks (> 15 s). */
async function withFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      handle = await open(lockPath, "wx", 0o600);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const st = await stat(lockPath).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 15_000) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      await new Promise((r) => setTimeout(r, 25 * Math.min(attempt + 1, 8)));
    }
  }
  if (!handle) throw new Error(`timed out waiting for lock ${lockPath}`);
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
  }
}

export class Store {
  readonly configPath: string;
  readonly secretsPath: string;
  private secretsQueue: Promise<unknown> = Promise.resolve();

  constructor(readonly dataDir: string = defaultDataDir()) {
    this.configPath = path.join(dataDir, "minerdeck.json");
    this.secretsPath = path.join(dataDir, "secrets.json");
  }

  /** Null when there is no config yet (first run → setup page). Throws ConfigError when invalid. */
  async loadConfig(): Promise<Config | null> {
    let text: string;
    try {
      text = await readFile(this.configPath, "utf8");
    } catch {
      return null;
    }
    return parseConfig(JSON.parse(text));
  }

  async saveConfig(c: Config): Promise<void> {
    parseConfig(c); // never write something we couldn't load back
    await writeAtomic(this.configPath, JSON.stringify(c, null, 2) + "\n");
  }

  async loadSecrets(): Promise<Secrets> {
    try {
      return JSON.parse(await readFile(this.secretsPath, "utf8")) as Secrets;
    } catch {
      return {};
    }
  }

  async saveSecrets(s: Secrets): Promise<void> {
    await writeAtomic(this.secretsPath, JSON.stringify(s, null, 2) + "\n", true);
  }

  /** Serialized (in-process + cross-process locked) read-modify-write helper for secrets. */
  updateSecrets(fn: (s: Secrets) => void): Promise<Secrets> {
    const run = this.secretsQueue.then(() =>
      withFileLock(`${this.secretsPath}.lock`, async () => {
        const s = await this.loadSecrets();
        fn(s);
        await this.saveSecrets(s);
        return s;
      }),
    );
    this.secretsQueue = run.catch(() => undefined);
    return run;
  }
}
