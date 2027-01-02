#!/usr/bin/env node
import { copyFile } from "node:fs/promises";
import path from "node:path";
import { publishPack } from "../../simulator/cli/published-artifact.ts";

const args = process.argv.slice(2);
/** @param {string} name */
const value = (name) => {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1]) throw new Error(`Missing ${name}`);
  return path.resolve(args[index + 1]);
};
const out = value("--out");
const pack = value("--pack");
const artifact = value("--artifact");
// The bundles carry third-party code (Snowball, the PostgreSQL stopwords), so served output
// carries the package's licence and notices, as the npm tarball does.
const notices = ["LICENSE", "THIRD_PARTY_NOTICES.txt"];
await publishPack(out, { pack, artifact }, ["index.html", "app.js", ...notices]);
await copyFile(path.join(import.meta.dirname, "../web/index.html"), path.join(out, "index.html"));
await copyFile(
  path.join(import.meta.dirname, `../web/${args.includes("--test") ? "test" : "production"}.js`),
  path.join(out, "app.js"),
);
for (const name of notices)
  await copyFile(path.join(import.meta.dirname, "..", name), path.join(out, name));
console.log(`Built ${out}`);
