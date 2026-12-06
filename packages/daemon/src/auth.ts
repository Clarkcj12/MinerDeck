/**
 * Security & access control for the dashboard HTTP server:
 *   - CIDR matching (IPv4, IPv6, IPv4-mapped IPv6)
 *   - Host header allowlist (blocks DNS rebinding)
 *   - scrypt password hashing (N=16384, r=8, p=1) with timing-safe verification
 *   - HttpOnly, SameSite=Strict session cookies + per-session CSRF tokens
 *   - Login rate limiting per client IP
 */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

function scryptAsync(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LEN, { N: n, r, p }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Hash a password into "scrypt$N$r$p$saltB64$hashB64" for secrets.json. */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < 8) throw new Error("password must be at least 8 characters");
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

/** Constant-time password verification against a stored scrypt hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  const salt = Buffer.from(parts[4]!, "base64");
  const expect = Buffer.from(parts[5]!, "base64");
  if (salt.length < 8 || expect.length !== KEY_LEN) return false;
  try {
    const actual = await scryptAsync(password, salt, n, r, p);
    return actual.length === expect.length && timingSafeEqual(actual, expect);
  } catch {
    return false;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// ------------------------------------------------------------------ IP / CIDR
/** Normalize IPv4-mapped IPv6 addresses (e.g. "::ffff:127.0.0.1" -> "127.0.0.1") and strip scope id. */
export function normalizeIp(raw: string): string {
  const noZone = raw.split("%")[0]!.trim().toLowerCase();
  if (noZone.startsWith("::ffff:")) {
    const v4 = noZone.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return noZone;
}

function ipv4ToBigInt(ip: string): bigint {
  const parts = ip.split(".").map(Number);
  return (
    (BigInt(parts[0]!) << 24n) | (BigInt(parts[1]!) << 16n) | (BigInt(parts[2]!) << 8n) | BigInt(parts[3]!)
  );
}

function ipv6ToBigInt(ip: string): bigint {
  const [leftRaw, rightRaw] = ip.split("::");
  const left = leftRaw ? leftRaw.split(":") : [];
  const right = rightRaw ? rightRaw.split(":") : [];
  const expand = (segs: string[]) => {
    const out: number[] = [];
    for (const s of segs) {
      if (s.includes(".")) {
        const v4 = ipv4ToBigInt(s);
        out.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        out.push(parseInt(s, 16));
      }
    }
    return out;
  };
  const l = expand(left);
  const r = expand(right);
  const zeros = Math.max(0, 8 - l.length - r.length);
  const full = [...l, ...new Array<number>(zeros).fill(0), ...r];
  let acc = 0n;
  for (const g of full) acc = (acc << 16n) | BigInt(g & 0xffff);
  return acc;
}

export function ipInCidr(rawIp: string, cidr: string): boolean {
  const ip = normalizeIp(rawIp);
  const [netRaw, prefixRaw] = cidr.trim().split("/");
  if (!netRaw) return false;
  const net = normalizeIp(netRaw);
  const vIp = isIP(ip);
  const vNet = isIP(net);
  if (!vIp || vIp !== vNet) return false;
  const bits = vIp === 4 ? 32 : 128;
  const prefix = prefixRaw === undefined ? bits : Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return false;
  if (prefix === 0) return true;
  const shift = BigInt(bits - prefix);
  const a = (vIp === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip)) >> shift;
  const b = (vIp === 4 ? ipv4ToBigInt(net) : ipv6ToBigInt(net)) >> shift;
  return a === b;
}

export function ipInCidrs(ip: string, cidrs: readonly string[]): boolean {
  return cidrs.some((c) => ipInCidr(ip, c));
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  return ip === "::1" || ipInCidr(ip, "127.0.0.0/8");
}

export function parseHostHeader(hostHeader: string | undefined): { name: string; port: string | null } {
  const h = (hostHeader ?? "").trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end === -1) return { name: h, port: null };
    const rest = h.slice(end + 1);
    return { name: h.slice(1, end), port: rest.startsWith(":") ? rest.slice(1) : null };
  }
  const idx = h.lastIndexOf(":");
  if (idx > 0 && h.indexOf(":") === idx) return { name: h.slice(0, idx), port: h.slice(idx + 1) };
  return { name: h, port: null };
}

export type ClientKind = "local" | "remote" | null;

export function classifyClient(
  rawIp: string,
  remoteEnabled: boolean,
  allowCidrs: readonly string[],
): ClientKind {
  if (isLoopbackIp(rawIp)) return "local";
  if (remoteEnabled && ipInCidrs(rawIp, allowCidrs)) return "remote";
  return null;
}

/** Validate Host header to block DNS rebinding attacks. */
export function hostAllowed(
  hostHeader: string | undefined,
  kind: ClientKind,
  port: number,
  allowCidrs: readonly string[],
): boolean {
  if (!kind || !hostHeader) return false;
  const { name, port: hport } = parseHostHeader(hostHeader);
  if (!name) return false;
  if (kind === "local") {
    return (
      (name === "127.0.0.1" || name === "localhost" || name === "::1") &&
      (hport === null || hport === String(port))
    );
  }
  // Remote: allow IP inside the configured allowlist, Tailscale MagicDNS (*.ts.net), or bare local machine names.
  if (isIP(name)) return ipInCidrs(name, allowCidrs);
  return name.endsWith(".ts.net") || !name.includes(".");
}

export function originAllowed(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin) return true;
  if (!hostHeader) return false;
  return origin === `http://${hostHeader}` || origin === `https://${hostHeader}`;
}

// ------------------------------------------------------------------ sessions & rate limit
export interface Session {
  id: string;
  csrf: string;
  expiresAt: number;
}

export class SessionStore {
  private sessions = new Map<string, Session>();
  readonly localCsrf = randomBytes(24).toString("base64url");

  constructor(private readonly ttlMs = 7 * 86_400_000) {}

  create(now = Date.now()): Session {
    const s: Session = {
      id: randomBytes(32).toString("base64url"),
      csrf: randomBytes(24).toString("base64url"),
      expiresAt: now + this.ttlMs,
    };
    this.sessions.set(s.id, s);
    return s;
  }

  get(id: string | undefined, now = Date.now()): Session | null {
    if (!id) return null;
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.expiresAt <= now) {
      this.sessions.delete(id);
      return null;
    }
    return s;
  }

  delete(id: string | undefined): void {
    if (id) this.sessions.delete(id);
  }

  prune(now = Date.now()): void {
    for (const [k, v] of this.sessions) if (v.expiresAt <= now) this.sessions.delete(k);
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

/** Sliding-window login rate limiter per IP. */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts = 10,
    private readonly windowMs = 5 * 60_000,
  ) {}

  allow(rawIp: string, now = Date.now()): boolean {
    const ip = normalizeIp(rawIp);
    const list = (this.hits.get(ip) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.maxAttempts) {
      this.hits.set(ip, list);
      return false;
    }
    list.push(now);
    this.hits.set(ip, list);
    return true;
  }

  prune(now = Date.now()): void {
    for (const [ip, list] of this.hits) {
      const kept = list.filter((t) => now - t < this.windowMs);
      if (kept.length) this.hits.set(ip, kept);
      else this.hits.delete(ip);
    }
  }
}
