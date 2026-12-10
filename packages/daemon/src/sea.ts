/**
 * Node.js Single Executable Application (SEA) helpers.
 *
 * When packaged via `node --build-sea`, the compiled React web UI (`packages/web/dist`) is
 * embedded directly into the binary as SEA assets under keys `web/<relative-path>`.
 * Outside a SEA (normal `node` / dev / tests), `isSea()` is false and lookups return null.
 */
import sea from "node:sea";

export type WebAssetReader = (relPath: string) => Buffer | null;

export function isSea(): boolean {
  try {
    return sea.isSea();
  } catch {
    return false;
  }
}

/** Normalize a URL-derived relative path (POSIX slashes) and reject traversal segments. */
export function normalizeAssetRelPath(relPath: string): string | null {
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned) return "index.html";
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts.join("/");
}

/** Read an embedded `web/<relPath>` asset from a Node SEA binary, or null if unavailable. */
export function getEmbeddedWebAsset(relPath: string): Buffer | null {
  if (!isSea()) return null;
  const norm = normalizeAssetRelPath(relPath);
  if (!norm) return null;
  try {
    const raw = sea.getRawAsset(`web/${norm}`);
    return Buffer.from(new Uint8Array(raw));
  } catch {
    return null;
  }
}

export function hasEmbeddedWeb(): boolean {
  return getEmbeddedWebAsset("index.html") !== null;
}
