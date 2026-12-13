#!/usr/bin/env node
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1]) throw new Error(`Missing ${name}`);
  return path.resolve(args[index + 1]);
};
const out = value("--out");
const pack = value("--pack");
const artifact = value("--artifact");
await mkdir(path.join(out, "pack"), { recursive: true });
for (const name of ["map.json", "presentation.json"])
  await copyFile(path.join(pack, name), path.join(out, "pack", name));
await copyFile(artifact, path.join(out, "pack/artifact.json"));
await copyFile(path.join(import.meta.dirname, "../web/index.html"), path.join(out, "index.html"));
await copyFile(
  path.join(import.meta.dirname, `../web/${args.includes("--test") ? "test" : "production"}.js`),
  path.join(out, "app.js"),
);
console.log(`Built ${out}`);
