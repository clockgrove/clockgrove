import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { discoverPostgresTools } from "./database/lib.mjs";

const require = createRequire(import.meta.url);
const capture = (command, args) => execFileSync(command, args, { encoding: "utf8" }).trim();
// Observed installation facts, shared by diagnostics; pins are not installed-version evidence.
export async function toolchainVersions() {
  const versions = { node: process.versions.node };
  const versionErrors = {};
  const observe = async (name, operation) => {
    try {
      versions[name] = await operation();
    } catch (error) {
      versionErrors[name] = error.message.split("\n")[0];
    }
  };
  await observe("pnpm", () => capture("pnpm", ["--version"]));
  await observe("corepack", () => capture("corepack", ["--version"]));
  await observe("opentofu", () => capture("tofu", ["version"]).split("\n")[0]);
  for (const name of ["vitest", "typescript", "@typescript/native", "wrangler"])
    await observe(
      name,
      () => JSON.parse(readFileSync(require.resolve(`${name}/package.json`), "utf8")).version,
    );
  await observe("workerd", () => {
    const wrangler = createRequire(require.resolve("wrangler/package.json"));
    const miniflare = createRequire(wrangler.resolve("miniflare/package.json"));
    return JSON.parse(readFileSync(miniflare.resolve("workerd/package.json"), "utf8")).version;
  });
  await observe("postgresql", async () => {
    const tools = await discoverPostgresTools();
    await observe("pgvector", () => {
      const control = readFileSync(
        path.join(capture(tools.pg_config, ["--sharedir"]), "extension/vector.control"),
        "utf8",
      );
      const version = /^default_version\s*=\s*'([^']+)'/mu.exec(control)?.[1];
      if (!version) throw new Error("pgvector control has no default_version");
      return version;
    });
    return capture(tools.postgres, ["--version"]);
  });
  return { versions, versionErrors };
}
