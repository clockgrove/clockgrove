// The lists of source files a program needs, made from the files themselves and never committed
// (issue 2301), so that two features that each add a file merge side by side:
//
// - checks, reads and policies beside world-command/visit.ts run in the order their files require;
// - `play.list.ts` imports guest play tools in listing order, the numeric prefix then the tool name;
// - `families.list.ts` beside each `families/` directory of visitor act exports every file in it;
// - `index.list.ts` in packages/domain/src and packages/kernel/src exports what each module there
//   says the package exports, in a comment of its own (packages/domain/docs/sections.md):
//     // package-export: *        a line of its own: everything the module exports
//     // package-export           above one exported declaration: that name
//     // package-export as Name   the same, under another name
//
// Whatever loads the sources writes the lists first: pnpm on an install and on every script
// (.pnpmfile.mjs), each Vitest config whose tests load them, the TypeScript hook that runs the sources
// (packages/simulator/cli/typescript-hooks.mjs) and the Worker build (ci/build.mjs).
// Imports nothing outside Node, as the first of them runs before the install.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The directories with a `families/` of visitor act. */
export const FAMILY_ROOTS = [
  "packages/kernel/src/visitor",
  "packages/application/src/visitor",
  "apps/runtime/src/guest-tools",
  "apps/runtime/src/visitor-looks",
];
/** The packages whose modules say what the package exports. */
export const EXPORT_ROOTS = ["packages/domain/src", "packages/kernel/src"];

const HEADER =
  "// Made by scripts/source-lists.mjs from the files it names; never edited or committed.\n";
const LIST = /\.list\.ts$/u;
const MARKER = /^[ \t]*\/\/ ?package-export.*$/gmu;
const DECLARATION =
  /^export (?:declare )?(?:(type|interface)|(?:abstract )?class|(?:async )?function\*?|const enum|const|enum) ([A-Za-z_$][\w$]*)/u;

const byText = (a, b) => (a < b ? -1 : Number(a > b));

/** The list of a `families/` directory that holds `names`. */
export function familyList(names) {
  const lines = names
    .filter((name) => name.endsWith(".ts"))
    .sort(byText)
    .map((name) => `export * from "./families/${name.slice(0, -".ts".length)}.js";\n`);
  return HEADER + lines.join("");
}

/** The line that exports what the module `file` (from its source root) marks, or undefined. */
export function moduleExports(file, text) {
  const from = `"./${file.slice(0, -".ts".length)}.js"`;
  const names = [];
  let whole = false;
  for (const marker of text.matchAll(MARKER)) {
    const line = `${file}:${text.slice(0, marker.index).split("\n").length}`;
    const said = marker[0].trim();
    if (said === "// package-export: *") {
      whole = true;
      continue;
    }
    const [, alias] = /^\/\/ package-export(?: as ([A-Za-z_$][\w$]*))?$/u.exec(said) ?? [said];
    if (!/^\/\/ package-export(?: as [A-Za-z_$][\w$]*)?$/u.test(said))
      throw new Error(`${line}: cannot read ${JSON.stringify(said)}`);
    const declared = DECLARATION.exec(text.slice(marker.index + marker[0].length + 1));
    if (!declared) throw new Error(`${line}: no exported declaration follows ${said}`);
    const [, type, name] = declared;
    names.push(`${type ? "type " : ""}${name}${alias ? ` as ${alias}` : ""}`);
  }
  if (whole && names.length > 0)
    throw new Error(`${file}: exports everything, so it marks no single declaration`);
  if (whole) return `export * from ${from};\n`;
  return names.length > 0 ? `export { ${names.join(", ")} } from ${from};\n` : undefined;
}

/** The export list of a source root that holds `files`, pairs of a path from it and a text. */
export function exportList(files) {
  const lines = files
    .toSorted(([a], [b]) => byText(a, b))
    .flatMap(([file, text]) => moduleExports(file, text) ?? []);
  return HEADER + lines.join("");
}

const modules = (directory) =>
  readdirSync(directory, { recursive: true })
    .map((name) => name.split(path.sep).join("/"))
    .filter((name) => name.endsWith(".ts") && !LIST.test(name));

/** Topological order, breaking ties by filename. Only the checked-in directory supplies imports. */
function gameOptions(files) {
  const options = new Map();
  for (const [file, text] of files.toSorted(([a], [b]) => byText(a, b))) {
    if (!file.startsWith("game-options/")) continue;
    const id = file.slice("game-options/".length, -3);
    if (!/^[a-z][a-zA-Z0-9-]*$/u.test(id)) throw new Error(`invalid game option file ${file}`);
    options.set(id, { text, needs: new Set() });
  }
  for (const [id, { text, needs }] of options) {
    for (const line of text.split("\n")) {
      if (!line.trim().startsWith("// game-order")) continue;
      const [, relation, other] =
        /^\/\/ game-order: (before|after) ([\w-]+)$/u.exec(line.trim()) ?? [];
      if (!options.has(other)) throw new Error(`${id}: invalid game order ${line}`);
      if (relation === "after") needs.add(other);
      else options.get(other).needs.add(id);
    }
  }
  const ordered = [];
  while (options.size) {
    const ready = [...options].find(([, { needs }]) => needs.size === 0);
    if (!ready) throw new Error(`cyclic game order: ${[...options.keys()].join(", ")}`);
    ordered.push(ready[0]);
    options.delete(ready[0]);
    for (const { needs } of options.values()) needs.delete(ready[0]);
  }
  const imports = ordered.map(
    (id, i) => `import { option as o${i} } from "./game-options/${id}.js";\n`,
  );
  return (
    HEADER +
    imports.join("") +
    `export const options = [${ordered.map((_, i) => `o${i}`).join(", ")}] as const;\n`
  );
}

const VISITS = "packages/application/src/world-command";

/** A rule's filename names it within its kind. Take the alphabetically first ready rule. */
function visitList(root, kind, type) {
  const directory = path.join(root, VISITS, kind);
  const names = modules(directory)
    .sort(byText)
    .map((file) => {
      if (!/^[a-z][a-z0-9-]*\.ts$/u.test(file))
        throw new Error(`${kind}: invalid rule file ${file}`);
      return file.slice(0, -3);
    });
  const needs = new Map(names.map((name) => [name, new Set()]));
  for (const name of names) {
    const text = readFileSync(path.join(directory, `${name}.ts`), "utf8");
    for (const [line] of text.matchAll(/^ *\/\/ *visit-.*$/gmu)) {
      const [, order, peer] =
        /^\/\/ visit-(before|after): ([a-z][a-z0-9-]*)$/u.exec(line.trim()) ?? [];
      if (!peer || !needs.has(peer)) throw new Error(`${kind}/${name}: invalid dependency ${line}`);
      if (order === "before") needs.get(peer).add(name);
      else needs.get(name).add(peer);
    }
  }
  const ordered = [];
  while (needs.size) {
    const ready = names.find((name) => needs.get(name)?.size === 0);
    if (!ready) throw new Error(`${kind}: cyclic visit rules: ${[...needs.keys()].join(", ")}`);
    ordered.push(ready);
    needs.delete(ready);
    for (const peers of needs.values()) peers.delete(ready);
  }
  const local = (name) => `rule_${name.replaceAll("-", "_")}`;
  return (
    HEADER +
    `import type { ${type} } from "./visit-rule.js";\n` +
    ordered.map((name) => `import ${local(name)} from "./${kind}/${name}.js";\n`).join("") +
    `export const ${kind}: readonly ${type}[] = [${ordered.map(local).join(", ")}];\n`
  );
}

/** Every list of the checkout at `root`, by its path: of a copy without the apps, the packages' lists. */
export function sourceLists(root) {
  const lists = new Map();
  const held = (directory) => existsSync(path.join(root, directory));
  const guest = "apps/runtime/src/guest-tools";
  if (held(guest)) {
    const tools = readdirSync(path.join(root, guest))
      .filter((name) => /^play-\d+-.+\.ts$/u.test(name))
      .sort(byText)
      .map((name) => `import "./${name.slice(0, -3)}.js";\n`);
    lists.set(`${guest}/play.list.ts`, HEADER + tools.join(""));
  }
  if (held(VISITS))
    for (const [kind, type] of Object.entries({
      checks: "VisitCheck",
      reads: "VisitRead",
      policies: "VisitPolicy",
    }))
      lists.set(`${VISITS}/${kind}.list.ts`, visitList(root, kind, type));
  for (const directory of FAMILY_ROOTS.filter(held))
    lists.set(
      `${directory}/families.list.ts`,
      familyList(readdirSync(path.join(root, directory, "families"))),
    );
  for (const directory of EXPORT_ROOTS.filter(held)) {
    const source = path.join(root, directory);
    const files = modules(source).map((file) => [
      file,
      readFileSync(path.join(source, file), "utf8"),
    ]);
    try {
      if (directory === "packages/domain/src")
        lists.set(`${directory}/game-options.list.ts`, gameOptions(files));
      lists.set(`${directory}/index.list.ts`, exportList(files));
    } catch (error) {
      throw new Error(`${directory}/${error.message}`, { cause: error });
    }
  }
  return lists;
}

/** Writes each list that is missing or no longer says what the files do. */
export function writeSourceLists(root = path.resolve(import.meta.dirname, "..")) {
  for (const [file, text] of sourceLists(root)) {
    const target = path.join(root, file);
    let held;
    try {
      held = readFileSync(target, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (held === text) continue;
    // Renamed into place: another process may be reading the list, or writing the same one.
    const made = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(made, text);
      renameSync(made, target);
    } finally {
      rmSync(made, { force: true });
    }
  }
}

if (import.meta.main) writeSourceLists();
