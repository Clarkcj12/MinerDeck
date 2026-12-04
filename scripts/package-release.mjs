/**
 * Package MinerDeck into a self-contained release folder under release/<platform>-<arch>/:
 *   - bundles @minerdeck/daemon CLI into a single CJS file via esbuild (no node_modules needed)
 *   - copies `packages/web/dist` -> `web/` and `minerdeck-ctrlc.exe` (Windows)
 *   - generates `SHA256SUMS.txt` for every artifact
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plat = process.platform === "win32" ? "win" : process.platform;
const arch = process.arch;
const stage = path.join(root, "release", `minerdeck-${plat}-${arch}`);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// 1. Bundle daemon CLI into a single standalone CJS file via esbuild JS API
const webRequire = createRequire(path.join(root, "packages/web/package.json"));
const viteRequire = createRequire(webRequire.resolve("vite"));
const esbuild = viteRequire("esbuild");

const bundlePath = path.join(stage, "minerdeck.cjs");
await esbuild.build({
  entryPoints: [path.join(root, "packages/daemon/dist/cli.js")],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  outfile: bundlePath,
  banner: { js: "/* MinerDeck bundled daemon */" },
  define: { "import.meta.dirname": "__dirname" },
});

// 2. Copy prebuilt React web UI
const webDist = path.join(root, "packages/web/dist");
if (!existsSync(path.join(webDist, "index.html"))) {
  throw new Error("packages/web/dist not found — run `pnpm build` first");
}
cpSync(webDist, path.join(stage, "web"), { recursive: true });

// 3. Copy Windows graceful-stop helper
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
function hashFile(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

const lines = [];
for (const entry of readdirSync(stage).sort()) {
  const full = path.join(stage, entry);
  if (statSync(full).isFile()) lines.push(`${hashFile(full)}  ${entry}`);
}
writeFileSync(path.join(stage, "SHA256SUMS.txt"), lines.join("\n") + "\n", "utf8");
console.log(`Staged release in ${stage}`);
