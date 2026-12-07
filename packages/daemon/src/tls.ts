/**
 * Pure-Node self-signed X.509 v3 certificate generator (ECDSA P-256 + SHA-256) and
 * fingerprint-pinned HTTPS client (with optional keep-alive connection pooling) for agent
 * communication — zero external dependencies, no openssl binary required on Windows or Linux.
 */
import { X509Certificate, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { platform } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { safeEqual } from "./auth.js";

/** Strip URL brackets from IPv6 literals (e.g. "[fd7a::1]" -> "fd7a::1"). */
export function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

// ------------------------------------------------------------------ minimal ASN.1 DER
function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

const derSeq = (...items: Buffer[]) => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTag(0x31, Buffer.concat(items));
const derInt = (buf: Buffer) => {
  let b = buf;
  while (b.length > 1 && b[0] === 0 && (b[1]! & 0x80) === 0) b = b.subarray(1);
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derTag(0x02, b);
};
const derBitString = (buf: Buffer) => derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
const derUtf8 = (s: string) => derTag(0x0c, Buffer.from(s, "utf8"));
const derCtx = (num: number, content: Buffer) => derTag(0xa0 | num, content);

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (const p of parts.slice(2)) {
    const enc: number[] = [p & 0x7f];
    let v = p >>> 7;
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(d: Date): Buffer {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const yr = d.getUTCFullYear();
  const tail = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  // RFC 5280 §4.1.2.5: dates through 2049 use UTCTime (0x17); 2050+ use GeneralizedTime (0x18).
  if (yr >= 1950 && yr <= 2049) return derTag(0x17, Buffer.from(`${pad(yr % 100)}${tail}`, "ascii"));
  return derTag(0x18, Buffer.from(`${pad(yr, 4)}${tail}`, "ascii"));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN ${label}-----\n${b64}-----END ${label}-----\n`;
}

export interface AgentCert {
  certPem: string;
  keyPem: string;
  /** Uppercase SHA-256 fingerprint ("AA:BB:...:FF"), matching ConfigSchema. */
  fingerprint256: string;
}

/** Generate an ECDSA P-256 self-signed X.509 v3 certificate valid for `validDays` days. */
export function generateSelfSignedCert(commonName = "minerdeck-agent", validDays = 3650): AgentCert {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  // ecdsa-with-SHA256: 1.2.840.10045.4.3.2
  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));
  // commonName: 2.5.4.3
  const name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(commonName))));
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + validDays * 86_400_000);
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f; // positive integer

  const tbs = derSeq(
    derCtx(0, derInt(Buffer.from([0x02]))), // v3
    derInt(serial),
    sigAlg,
    name,
    derSeq(derTime(notBefore), derTime(notAfter)),
    name,
    spkiDer,
  );

  const signature = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature));
  const certPem = toPem("CERTIFICATE", certDer);
  const parsed = new X509Certificate(certPem);
  return { certPem, keyPem, fingerprint256: parsed.fingerprint256 };
}

/** Load or generate the agent's persistent self-signed TLS cert in `dataDir`. */
export async function loadOrCreateAgentCert(
  dataDir: string,
  commonName = "minerdeck-agent",
): Promise<AgentCert> {
  const certPath = path.join(dataDir, "agent-cert.pem");
  const keyPath = path.join(dataDir, "agent-key.pem");
  try {
    const [certPem, keyPem] = await Promise.all([readFile(certPath, "utf8"), readFile(keyPath, "utf8")]);
    const parsed = new X509Certificate(certPem);
    return { certPem, keyPem, fingerprint256: parsed.fingerprint256 };
  } catch (e) {
    // Only generate a new cert when files don't exist yet; never silently rotate fingerprints on
    // transient locks, EACCES, or corrupt files (which would break pinning on all dashboards).
    if ((e as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      throw new Error(`failed to load agent TLS cert/key in ${dataDir}: ${(e as Error).message}`, {
        cause: e,
      });
    }
    const cert = generateSelfSignedCert(commonName);
    await mkdir(dataDir, { recursive: true });
    await writeFile(certPath, cert.certPem, { encoding: "utf8", mode: 0o644 });
    await writeFile(keyPath, cert.keyPem, { encoding: "utf8", mode: 0o600 });
    if (platform() !== "win32") await chmod(keyPath, 0o600);
    return cert;
  }
}

/**
 * Custom https.Agent that verifies the peer's SHA-256 certificate fingerprint on every new TLS
 * connection *before* returning the socket to Node's HTTP pool (so X-Agent-Key is never sent
 * to an unverified peer, even on keep-alive pooled connections).
 */
class PinnedHttpsAgent extends https.Agent {
  constructor(
    private readonly expectedFp: string,
    private readonly handshakeTimeoutMs = 6000,
  ) {
    super({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 2 });
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: tls.TLSSocket) => void,
  ): tls.TLSSocket | null {
    const rawHost = String(options.host ?? options.hostname ?? "127.0.0.1");
    const host = stripIpv6Brackets(rawHost);
    const port = Number(options.port ?? 443);
    // Deliberately do NOT forward `options.session` (TLS session resumption): resumed TLS 1.2
    // sessions may return an empty getPeerCertificate(), which would break strict pin verification.
    const sock = tls.connect({
      host,
      port,
      ...(isIP(host) ? {} : { servername: host }),
      rejectUnauthorized: false,
    });
    const fp = this.expectedFp;
    let settled = false;
    const timer = setTimeout(() => {
      done(new Error("agent TLS handshake timed out"));
    }, this.handshakeTimeoutMs);
    const done = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        sock.destroy(err);
        callback?.(err, sock);
      } else {
        callback?.(null, sock);
      }
    };
    sock.once("error", (err) => done(err));
    sock.once("secureConnect", () => {
      const actual = (sock.getPeerCertificate(false).fingerprint256 ?? "").toUpperCase();
      if (!actual || !safeEqual(actual, fp)) {
        done(
          new Error(
            `agent certificate fingerprint mismatch (got ${actual || "none"}) — re-pair this agent if its cert changed`,
          ),
        );
        return;
      }
      done(null);
    });
    // Return null so http.Agent waits for callback(null, sock) after fingerprint verification!
    return callback ? null : sock;
  }
}

/**
 * Pool of keep-alive `PinnedHttpsAgent` instances keyed by `(origin, expectedFingerprint)`.
 */
export class PinnedAgentPool {
  private agents = new Map<string, https.Agent>();

  get(origin: string, expectedFp: string, handshakeTimeoutMs = 6000): https.Agent {
    const key = `${origin}|${expectedFp}`;
    let ag = this.agents.get(key);
    if (!ag) {
      ag = new PinnedHttpsAgent(expectedFp, handshakeTimeoutMs);
      this.agents.set(key, ag);
    }
    return ag;
  }

  /** Destroy pooled agents whose `origin|fingerprint` is no longer in `activeKeys`. */
  prune(activeKeys: Set<string>): void {
    for (const [key, ag] of this.agents) {
      if (!activeKeys.has(key)) {
        ag.destroy();
        this.agents.delete(key);
      }
    }
  }

  destroy(): void {
    for (const ag of this.agents.values()) ag.destroy();
    this.agents.clear();
  }
}

export interface PinnedRequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** Expected SHA-256 fingerprint ("AA:BB:..."); required for self-signed HTTPS agents. */
  certFingerprint?: string;
  timeoutMs?: number;
  /** Optional keep-alive pool to reuse verified TLS connections across polls. */
  pool?: PinnedAgentPool;
}

function readJsonResponse<T>(req: http.ClientRequest, timeoutMs: number, body?: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const code = res.statusCode ?? 0;
        if (code < 200 || code >= 300) {
          reject(new Error(`agent HTTP ${code}: ${text.slice(0, 200)}`));
          return;
        }
        try {
          resolve(JSON.parse(text) as T);
        } catch (e) {
          reject(new Error(`invalid JSON from agent: ${(e as Error).message}`));
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("agent request timed out")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Send an HTTPS request to an agent with strict SHA-256 certificate fingerprint pinning.
 * Verifies the peer certificate on TLS handshake *before* transmitting any HTTP headers
 * (so X-Agent-Key is never sent to an unverified peer).
 */
export async function pinnedHttpsJson<T = unknown>(
  urlStr: string,
  opts: PinnedRequestOptions = {},
): Promise<T> {
  const u = new URL(urlStr);
  if (u.protocol !== "https:") {
    throw new Error(`agent transport requires https:// (got ${u.protocol})`);
  }
  if (!opts.certFingerprint) {
    throw new Error("agent certFingerprint is required for pinned HTTPS");
  }
  const expectedFp = opts.certFingerprint.trim().toUpperCase();
  const timeoutMs = opts.timeoutMs ?? 6000;
  const host = stripIpv6Brackets(u.hostname);
  const port = u.port ? Number(u.port) : 443;

  // Pooled keep-alive path: PinnedHttpsAgent.createConnection verifies the peer fingerprint
  // on `secureConnect` before handing the socket back to Node's HTTP pool.
  if (opts.pool) {
    const agent = opts.pool.get(u.origin, expectedFp, timeoutMs);
    const req = https.request({
      hostname: host,
      port,
      path: `${u.pathname}${u.search}`,
      method: opts.method ?? "GET",
      agent,
      ...(isIP(host) ? {} : { servername: host }),
      headers: {
        Host: u.host,
        "User-Agent": "MinerDeck/0.1",
        ...(opts.body ? { "Content-Length": String(Buffer.byteLength(opts.body)) } : {}),
        ...opts.headers,
      },
    });
    return readJsonResponse<T>(req, timeoutMs, opts.body);
  }

  // One-shot path: establish TLS and verify pinned SHA-256 fingerprint before sending HTTP.
  const sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const s = tls.connect({
      host,
      port,
      ...(isIP(host) ? {} : { servername: host }),
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error("agent TLS handshake timed out"));
    }, timeoutMs);
    s.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    s.once("secureConnect", () => {
      clearTimeout(timer);
      const actual = (s.getPeerCertificate(false).fingerprint256 ?? "").toUpperCase();
      if (!actual || !safeEqual(actual, expectedFp)) {
        s.destroy();
        reject(
          new Error(
            `agent certificate fingerprint mismatch (got ${actual || "none"}) — re-pair this agent if its cert changed`,
          ),
        );
        return;
      }
      resolve(s);
    });
  });

  const pinnedAgent = new http.Agent({ keepAlive: false });
  pinnedAgent.createConnection = () => sock;
  const req = http.request({
    hostname: host,
    port,
    path: `${u.pathname}${u.search}`,
    method: opts.method ?? "GET",
    agent: pinnedAgent,
    headers: {
      Host: u.host,
      Connection: "close",
      "User-Agent": "MinerDeck/0.1",
      ...(opts.body ? { "Content-Length": String(Buffer.byteLength(opts.body)) } : {}),
      ...opts.headers,
    },
  });
  return readJsonResponse<T>(req, timeoutMs, opts.body);
}
