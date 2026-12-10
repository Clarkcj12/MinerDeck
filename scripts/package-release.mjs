/**
 * Package MinerDeck into a self-contained release folder under release/minerdeck-<os>-<arch>/:
 *   - Default (Node.js 25.5+ / 26+ with `--build-sea`):
 *       1. Bundles @minerdeck/daemon CLI into a single CJS script via esbuild.
 *       2. Embeds all `packages/web/dist/` files as SEA assets (`web/<rel>`).
 *       3. Runs `node --build-sea` to emit a standalone `minerdeck.exe` (Windows) or `minerdeck` (Linux)
 *          that needs NO Node.js installation and NO separate `web/` directory.
 *       4. Places `minerdeck-ctrlc.exe` side-by-side on Windows (clean for Authenticode signing, no AV dropper).
 *   - `--bundle-only` (or older Node without `--build-sea`):
 *       Emits the lightweight `minerdeck.cjs` + `web/` + `minerdeck-ctrlc.exe` bundle.
 *   - Always copies LICENSE, SECURITY.md, minerdeck.schema.json and writes SHA256SUMS.txt.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plat = process.platform === "win32" ? "win" : process.platform;
const arch = process.arch;
const stage = path.join(root, "release", `minerdeck-${plat}-${arch}`);
const bundleOnly = process.argv.includes("--bundle-only");

function supportsBuildSea() {
  try {
    const help = execFileSync(process.execPath, ["--help"], { encoding: "utf8" });
    return help.includes("--build-sea");
  } catch {
    return false;
  }
}

function collectWebAssets(dir, prefix = "web", out = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const key = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectWebAssets(full, key, out);
    } else if (entry.isFile()) {
      out[key] = full;
    }
  }
  return out;
}

const webDist = path.join(root, "packages/web/dist");
if (!existsSync(path.join(webDist, "index.html"))) {
  throw new Error("packages/web/dist not found — run `pnpm build` first");
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

const useSea = !bundleOnly && supportsBuildSea();
const buildTmp = useSea ? mkdtempSync(path.join(tmpdir(), "minerdeck-sea-")) : null;

try {
  // 1. Bundle daemon CLI into a single standalone CJS file via esbuild JS API
  const webRequire = createRequire(path.join(root, "packages/web/package.json"));
  const viteRequire = createRequire(webRequire.resolve("vite"));
  const esbuild = viteRequire("esbuild");

  const bundlePath = useSea ? path.join(buildTmp, "minerdeck.cjs") : path.join(stage, "minerdeck.cjs");
  await esbuild.build({
    entryPoints: [path.join(root, "packages/daemon/dist/cli.js")],
    bundle: true,
    platform: "node",
    target: useSea ? "node26" : "node24",
    format: "cjs",
    outfile: bundlePath,
    banner: {
      js: '/* MinerDeck bundled daemon */\nconst __MINERDECK_DIR = typeof __dirname !== "undefined" ? __dirname : require("node:path").dirname(process.execPath);',
    },
    define: { "import.meta.dirname": "__MINERDECK_DIR" },
  });

  if (useSea) {
    // 2. Build standalone executable with embedded React web UI via `node --build-sea`
    const binName = process.platform === "win32" ? "minerdeck.exe" : "minerdeck";
    const binPath = path.join(stage, binName);
    const seaConfigPath = path.join(buildTmp, "sea-config.json");
    const assets = collectWebAssets(webDist);
    const seaConfig = {
      main: bundlePath,
      output: binPath,
      mainFormat: "commonjs",
      disableExperimentalSEAWarning: true,
      useCodeCache: true,
      assets,
    };
    writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2) + "\n", "utf8");
    console.log(
      `Building standalone SEA binary (${binName}) with ${Object.keys(assets).length} embedded web assets...`,
    );
    execFileSync(process.execPath, ["--build-sea", seaConfigPath], { stdio: "inherit" });
    if (process.platform !== "win32") chmodSync(binPath, 0o755);
  } else {
    if (!bundleOnly) {
      console.warn(
        `Warning: ${process.version} does not support \`node --build-sea\` (requires Node 26+). Falling back to minerdeck.cjs bundle.`,
      );
    }
    // 2b. Copy prebuilt React web UI alongside minerdeck.cjs
    cpSync(webDist, path.join(stage, "web"), { recursive: true });
  }

  // 3. Copy Windows graceful-stop / keep-awake helper side-by-side (clean for Authenticode signing)
  if (process.platform === "win32") {
    const helper = path.join(root, "helper-win/target/release/minerdeck-ctrlc.exe");
    if (!existsSync(helper)) {
      throw new Error("minerdeck-ctrlc.exe not found — run `cargo build --release` in helper-win/");
    }
    cpSync(helper, path.join(stage, "minerdeck-ctrlc.exe"));
  }

  // 4. Copy schema, license, and security docs
  for (const doc of ["LICENSE", "SECURITY.md", "minerdeck.schema.json"]) {
    const src = path.join(root, doc);
    if (existsSync(src)) cpSync(src, path.join(stage, doc));
  }

  // 5. Generate SHA256SUMS.txt for all top-level release files
  const hashFile = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
  const lines = [];
  for (const entry of readdirSync(stage).sort()) {
    const full = path.join(stage, entry);
    if (statSync(full).isFile()) lines.push(`${hashFile(full)}  ${entry}`);
  }
  writeFileSync(path.join(stage, "SHA256SUMS.txt"), lines.join("\n") + "\n", "utf8");
  console.log(`Staged ${useSea ? "SEA standalone" : "CJS bundle"} release in ${stage}`);
} finally {
  if (buildTmp) rmSync(buildTmp, { recursive: true, force: true });
}
