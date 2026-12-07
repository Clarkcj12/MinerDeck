import { createHash, randomBytes } from "node:crypto";
import type { Store } from "./store.js";

/** Create (or rotate) the /metrics bearer token. Only its SHA-256 is stored; the token is shown once. */
export async function cmdMetricsToken(store: Store, portOverride?: number): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await store.updateSecrets((s) => {
    s.metricsTokenHash = createHash("sha256").update(token).digest("hex");
  });
  const cfg = await store.loadConfig().catch(() => null);
  const port = portOverride ?? cfg?.server.port ?? 8420;
  console.log(
    `Metrics token (shown once). Restart MinerDeck to apply it; the previous token stops working after the restart:\n\n  ${token}\n`,
  );
  console.log("Prometheus scrape config (remote access must be enabled and allow the Prometheus host):\n");
  console.log(`  - job_name: minerdeck
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: ${token}
    static_configs:
      - targets: ["<this-pc>:${port}"]
`);
  return token;
}
