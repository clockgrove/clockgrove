// The lists of what a feature declares in a module of its own (packages/domain/docs/sections.md):
// one line for each file of a directory, sorted. No tool that loads the sources can list a
// directory, and two branches that each add a line to a committed list conflict, so the lists are
// git-ignored and written here. Importing this module writes this checkout's: whatever compiles,
// runs or bundles the sources imports it first, or runs it.
//
//   node scripts/feature-lists.mjs
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Each directory of modules; its list is `<directory>.generated.ts` beside it. */
export const FEATURE_DIRECTORIES = [
  "packages/domain/src/sections",
  "packages/kernel/src/visitor/declarations",
  "packages/world-pack-sdk/src/declarations",
];

/** The text of the list of a directory's files. */
export function featureList(directory, names) {
  const lines = names
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => `export * from "./${path.basename(directory)}/${name.slice(0, -3)}.js";\n`);
  return `// Written by scripts/feature-lists.mjs from the files of ${path.basename(directory)}/; never committed.\n${lines.join("")}`;
}

/** Writes each list of the checkout at `root` that differs from its directory. */
export function writeFeatureLists(root) {
  for (const directory of FEATURE_DIRECTORIES) {
    let names;
    try {
      names = readdirSync(path.join(root, directory));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const file = path.join(root, `${directory}.generated.ts`);
    const text = featureList(directory, names);
    let held;
    try {
      held = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (held === text) continue;
    // Checks run side by side: each sees the whole old list or the whole new one.
    const next = `${file}.${process.pid}.tmp`;
    writeFileSync(next, text);
    renameSync(next, file);
  }
}

writeFeatureLists(fileURLToPath(new URL("..", import.meta.url)));
