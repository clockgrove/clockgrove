// Keep the latest successful control per group in the cache CI saves on main.
// The live scan is never inside this cache. A failed or interrupted proof cannot
// publish a success for new inputs.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const cache = path.join(root, ".turbo/cache/proofs");
const common = [
  "scripts/rule-proofs.mjs",
  "scripts/boundary-run.mjs",
  "package.json",
  "pnpm-lock.yaml",
];

export function contents(files) {
  return files.map((file) => [file, readFileSync(path.join(root, file), "utf8")]);
}

// Standalone invocations and the Turbo runner must identify the same tools.
export function compilerKey() {
  const native = new URL(import.meta.resolve("@typescript/native/package.json"));
  const toolFiles = [
    path.join(root, "node_modules/.bin/tsc"),
    native,
    new URL(JSON.parse(readFileSync(native)).bin.tsc, native),
    new URL(import.meta.resolve("typescript/package.json")),
  ];
  const digest = createHash("sha256").update(process.version);
  for (const file of toolFiles) digest.update(readFileSync(file));
  return digest.digest("hex");
}

let toolKey;

export async function prove(module, group, fixtures, check) {
  // Partial source trees can still exercise the rules, but have no
  // lockfile to identify the tools whose results would be reused.
  if (!existsSync(path.join(root, "pnpm-lock.yaml"))) return check();
  toolKey ??= createHash("sha256")
    .update(JSON.stringify([compilerKey(), contents(common)]))
    .digest("hex");
  const rule = path.relative(root, fileURLToPath(module));
  const record = path.join(cache, path.basename(rule) + "-" + group);
  const digest = createHash("sha256")
    .update(JSON.stringify([toolKey, contents([rule]), fixtures]))
    .digest("hex");
  if (
    !["push", "merge_group"].includes(process.env.GITHUB_EVENT_NAME) &&
    existsSync(record) &&
    readFileSync(record, "utf8") === digest
  )
    return;
  console.log("Proving", path.basename(record));
  await check();
  if (process.env.TURBO_CACHE !== "local:r") {
    mkdirSync(cache, { recursive: true });
    writeFileSync(record, digest);
  }
}
