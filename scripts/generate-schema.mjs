import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configJsonSchema } from "../packages/core/dist/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "minerdeck.schema.json");
const schema = configJsonSchema();
writeFileSync(out, JSON.stringify(schema, null, 2) + "\n", "utf8");
console.log(`Wrote ${out}`);
