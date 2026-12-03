#!/usr/bin/env node
// Refuses a release that must not go out: node packages/client/release/check.mjs <tarball>
//
// - the tarball is any package but @clockgrove/client, or its manifest is not public;
// - another workspace package is not private, so a publish could carry it too;
// - its version is already on the registry (CLOCKGROVE_NPM_REGISTRY, default npmjs.org).
// An unreadable registry answer fails closed.
//
// `--refuse-source-publish` is the workspace package's prepublishOnly hook: the package is
// published only from the tarball release/pack.mjs builds, never from its TypeScript sources.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_NAME } from "./rules.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const argument = process.argv[2];

if (argument === "--refuse-source-publish") {
  console.error(
    `${PACKAGE_NAME} is published from the tarball release/pack.mjs builds, never from this directory; see docs/runbooks/release.md`,
  );
  process.exit(1);
}
if (!argument) {
  console.error("usage: node packages/client/release/check.mjs <tarball>");
  process.exit(2);
}

const refusals = [];
const manifest = JSON.parse(
  execFileSync("tar", ["-xzOf", resolve(argument), "package/package.json"], { encoding: "utf8" }),
);
if (manifest.name !== PACKAGE_NAME)
  refusals.push(`the tarball is ${manifest.name}; only ${PACKAGE_NAME} is published`);
if (manifest.private !== undefined) refusals.push("the tarball's manifest sets private");

for (const directory of await workspacePackages()) {
  const workspace = JSON.parse(await readFile(join(root, directory, "package.json"), "utf8"));
  if (workspace.name !== PACKAGE_NAME && workspace.private !== true)
    refusals.push(
      `${workspace.name} (${directory}) is not private; only ${PACKAGE_NAME} is public`,
    );
}

const registry = (process.env.CLOCKGROVE_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(
  /\/+$/u,
  "",
);
const response = await fetch(`${registry}/${manifest.name.replaceAll("/", "%2f")}`, {
  headers: { accept: "application/vnd.npm.install-v1+json" },
});
if (response.status === 200) {
  const { versions = {} } = await response.json();
  if (Object.hasOwn(versions, manifest.version))
    refusals.push(`${manifest.name}@${manifest.version} is already on ${registry}`);
} else if (response.status !== 404) {
  refusals.push(
    `${registry} answered ${response.status} for ${manifest.name}; cannot tell whether ${manifest.version} is published`,
  );
}

if (refusals.length > 0) {
  for (const refusal of refusals) console.error(`release refused: ${refusal}`);
  process.exit(1);
}
console.log(`${manifest.name}@${manifest.version} may be published`);

/** The workspace's package directories, from pnpm-workspace.yaml (`dir` or `dir/*` entries). */
async function workspacePackages() {
  const text = await readFile(join(root, "pnpm-workspace.yaml"), "utf8");
  const block = text.split(/^packages:\n/mu)[1]?.split(/\n(?!\s+-)/u)[0] ?? "";
  const directories = [];
  for (const [, pattern] of block.matchAll(/^\s+-\s+["']?([^"'\n]+?)["']?\s*$/gmu)) {
    if (!pattern.endsWith("/*")) {
      directories.push(pattern);
      continue;
    }
    const parent = pattern.slice(0, -2);
    for (const entry of await readdir(join(root, parent), { withFileTypes: true }))
      if (entry.isDirectory() && existsSync(join(root, parent, entry.name, "package.json")))
        directories.push(`${parent}/${entry.name}`);
  }
  return directories;
}
