#!/usr/bin/env node
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { publishedArtifact } from "../../simulator/cli/published-artifact.ts";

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
/** @param {string} file
 * @returns {Promise<string>} */
const canonical = async (file) => {
  try {
    return await realpath(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    return path.join(await canonical(parent), path.basename(file));
  }
};
/** @param {string} parent
 * @param {string} child */
const contains = (parent, child) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
};
// The bundles carry third-party code (Snowball, the PostgreSQL stopwords), so served output
// carries the package's licence and notices, as the npm tarball does.
const notices = ["LICENSE", "THIRD_PARTY_NOTICES.txt"];
const sources = await Promise.all([pack, artifact].map(canonical));
const destinations = [
  out,
  ...[
    "pack",
    "pack/map.json",
    "pack/presentation.json",
    "pack/artifact.json",
    "index.html",
    "app.js",
    ...notices,
  ].map((name) => path.join(out, name)),
];
for (const destination of destinations) {
  const resolved = await canonical(destination);
  if (sources.some((source) => contains(source, resolved) || contains(resolved, source)))
    throw new Error("Web output must not overlap the source pack or artifact");
}
/** @type {Record<string, Uint8Array>} */
const files = {};
for (const name of ["map.json", "presentation.json"])
  files[name] = await readFile(path.join(pack, name));
files["artifact.json"] = publishedArtifact(await readFile(artifact), files);
await mkdir(path.join(out, "pack"), { recursive: true });
for (const [name, bytes] of Object.entries(files))
  await writeFile(path.join(out, "pack", name), bytes);
await copyFile(path.join(import.meta.dirname, "../web/index.html"), path.join(out, "index.html"));
await copyFile(
  path.join(import.meta.dirname, `../web/${args.includes("--test") ? "test" : "production"}.js`),
  path.join(out, "app.js"),
);
for (const name of notices)
  await copyFile(path.join(import.meta.dirname, "..", name), path.join(out, name));
console.log(`Built ${out}`);
