import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import "./feature-lists.mjs";

const tsc = path.resolve("node_modules/.bin/tsc");
const cache = ".turbo/cache/types";
const relative = (file) => path.relative(cache, file).split(path.sep).join("/");
const { packages } = parse(readFileSync("pnpm-workspace.yaml", "utf8"));
const configs = globSync(packages.map((pattern) => pattern + "/tsconfig.json")).sort();
const groups = new Map();
for (const config of configs) {
  // Ask the same compiler that will check the files to expand include/exclude
  // and inherited defaults. In particular, never pool different ambient types.
  const { compilerOptions, files } = JSON.parse(execFileSync(tsc, ["--showConfig", "-p", config]));
  const key = JSON.stringify(compilerOptions);
  if (!groups.has(key)) groups.set(key, { config, files: [] });
  const directory = path.dirname(config);
  for (const file of files) groups.get(key).files.push(relative(path.join(directory, file)));
}

mkdirSync(cache, { recursive: true });
for (const { config, files } of groups.values()) {
  const project = path.join(cache, path.basename(path.dirname(config)) + ".json");
  // Inherit paths at their original location. Explicit roots replace the
  // project's globs and remain relative when the cache moves to another clone.
  writeFileSync(project, JSON.stringify({ extends: relative(config), files, include: [] }));
  const result = spawnSync(
    tsc,
    ["-p", project, "--incremental", "--checkers", "1", ...process.argv.slice(2)],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
