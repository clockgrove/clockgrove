#!/usr/bin/env node
// Each family of visitor act has a file in the kernel and one in the application, so two features
// that each add one merge side by side (packages/kernel/docs/visitor-families.md). This holds the
// layout: each list equals its directory, each file declares its own id, no family reads another,
// and the long files the families came from hold none of their rules.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const kernel = "packages/kernel/src";
const application = "packages/application/src";
const guest = "apps/runtime/src/guest-tools";

/** `interface` is what a family's file extends; `suffix` ends the constant it exports. */
const places = [
  { root: `${kernel}/visitor`, interface: "VisitorFamilies", suffix: "Family", every: true },
  { root: `${application}/visitor`, interface: "VisitorFamilies", suffix: "Family", every: true },
  // A family with nothing to show or say has no file here.
  { root: guest, interface: "GuestFamilies", suffix: "GuestFamily", every: false },
];

/** The files that keep public entry points and wiring, and everything each may declare. */
const entryPoints = {
  [`${kernel}/world.ts`]: [
    "EVERY_COMMAND",
    "INPUT_STATE_CHECKS",
    "PRODUCTION",
    "PolicyFreePack",
    "WORLD_KERNEL",
    "WholeWorldRefused",
    "buildWorldKernel",
    "checkRegistered",
    "checkRegisteredWorldInvariants",
    "checkWholeWorld",
    "checkWorldInvariants",
    "checkWorldTransitionInvariants",
    "executeWorldKernel",
    "observeWholeWorldChecks",
    "openLiveWorld",
    "policyFree",
    "wholeWorldListeners",
    "worldRegistryIdentity",
    "worldRuleCommandEffects",
    "worldStateChecks",
  ],
  [`${application}/world-command.ts`]: [
    "AdvanceDueWorkRequest",
    "AdvanceDueWorkResult",
    "DueSchedule",
    "DueWorkPorts",
    "DueWorkReader",
    "EcologyControlEvidence",
    "MEDIA_WITHDRAWAL",
    "PendingWorldWork",
    "WorldPartitionRequest",
    "WorldPartitionScope",
    "advanceDueWork",
    "continuationCommand",
    "continueWorldCommand",
    "dueWorkAdvanceCommand",
    "executeBranchChangesetCommand",
    "executeEcologyControl",
    "executeMediaWithdrawal",
    "executePromotedOperation",
    "executeRuleCommand",
    "executeWorldCommand",
    "previewStepCommandId",
    "ruleFiringCommand",
    "scopeOf",
    "trustedRequest",
  ],
  [`${application}/visitor-command.ts`]: [
    "AdmittedVisitorAct",
    "VisitorCommonsAction",
    "admitVisitorAct",
    "isVisitorCommand",
    "replayCommons",
    "visitorAction",
    "visitorCommandGrant",
    "visitorPossession",
  ],
};

// The planted defects each change one file, so every other file's reading is kept.
const kept = new Map();
function once(key, file, text, read) {
  const last = kept.get(`${key} ${file}`);
  if (last?.text === text) return last.value;
  const value = read();
  if (!last) kept.set(`${key} ${file}`, { text, value });
  return value;
}
const parse = (file, text) =>
  once("ast", file, text, () => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
const idOf = (file) => path.basename(file, ".ts");

/** The files a file imports or exports from, as repository paths. */
const sources = (file, ast) => once("from", file, ast.text, () => readSources(file, ast));
function readSources(file, ast) {
  const found = [];
  walk(ast, (node) => {
    const from =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
            ? node.argument.literal
            : undefined;
    if (from && ts.isStringLiteralLike(from) && from.text.startsWith("."))
      found.push(path.posix.join(path.posix.dirname(file), from.text).replace(/\.js$/u, ".ts"));
  });
  return found;
}

/** The members a file gives `name`, or undefined when it does not declare it. */
const declaredMembers = (ast, name) =>
  once(name, ast.fileName, ast.text, () => readMembers(ast, name));
function readMembers(ast, name) {
  let members;
  walk(ast, (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name)
      members = [...(members ?? []), ...node.members.map((member) => member.name?.getText())];
  });
  return members;
}

function topLevelNames(ast) {
  return ast.statements.flatMap((statement) => {
    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.map(({ name }) => name.getText());
    return "name" in statement && statement.name ? [statement.name.text] : [];
  });
}

/** The `id` strings of the constants a family's file exports for its place's list. */
function familyIds(ast, suffix) {
  return ast.statements
    .filter(ts.isVariableStatement)
    .flatMap(({ declarationList }) => declarationList.declarations)
    .filter(({ name }) => name.getText().endsWith(suffix))
    .map(({ name, initializer }) => {
      const id =
        initializer &&
        ts.isObjectLiteralExpression(initializer) &&
        initializer.properties.find((item) => item.name?.getText() === "id");
      return { name: name.getText(), id: id?.initializer?.text };
    });
}

function placeProblems(place, files, asts) {
  const problems = [];
  const directory = `${place.root}/families/`;
  const listFile = `${place.root}/families.ts`;
  const own = [...files.keys()].filter((file) => file.startsWith(directory)).sort();
  const listed = files
    .get(listFile)
    .split("\n")
    .filter((line) => line && !line.startsWith("//"));
  const expected = own.map((file) => `export * from "./families/${idOf(file)}.js";`);
  for (const [i, file] of own.entries())
    if (!listed.includes(expected[i])) problems.push(`${file}: missing from ${listFile}`);
  for (const [i, line] of listed.entries())
    if (!expected.includes(line) || listed.indexOf(line) !== i)
      problems.push(`${listFile}: holds only one line for each family's file, not ${line}`);
  const owners = new Map();
  for (const file of own) {
    if (!/^[a-z][a-z0-9]*\.ts$/u.test(file.slice(directory.length)))
      problems.push(`${file}: expected a family's file, named by its id in lower case`);
    const id = idOf(file);
    const ast = asts.get(file);
    const families = familyIds(ast, place.suffix);
    for (const family of families) {
      const owner = owners.get(family.id);
      if (owner) problems.push(`${file}: shares the id ${family.id} with ${owner}`);
      owners.set(family.id, file);
    }
    if (families.length !== 1 || families[0].id !== id || families[0].name !== id + place.suffix)
      problems.push(`${file}: must export exactly ${id}${place.suffix}, whose id is "${id}"`);
    for (const source of sources(file, ast))
      if (source.startsWith(directory) || source === listFile || entryPoints[source])
        problems.push(`${file}: imports ${source}; what families share is passed to them`);
  }
  for (const [file, ast] of asts) {
    if (!file.startsWith(`${place.root}/`)) continue;
    const members = declaredMembers(ast, place.interface);
    const allowed = own.includes(file)
      ? [idOf(file)]
      : file === `${place.root}/family.ts`
        ? []
        : undefined;
    if (JSON.stringify(members) !== JSON.stringify(allowed))
      problems.push(
        `${file}: ${allowed ? `must give ${place.interface} exactly [${allowed}]` : `must not declare ${place.interface}`}, found [${members ?? "no declaration"}]`,
      );
  }
  return problems;
}

/** Every departure from the layout in `files`, a map of repository path to text. */
export function visitorFamilyProblems(files) {
  const problems = [];
  const asts = new Map([...files].map(([file, text]) => [file, parse(file, text)]));
  const ids = places.map(
    ({ root }) =>
      new Set([...files.keys()].filter((file) => file.startsWith(`${root}/families/`)).map(idOf)),
  );
  const all = new Set(ids.flatMap((held) => [...held]));
  for (const [i, place] of places.entries()) {
    problems.push(...placeProblems(place, files, asts));
    if (place.every)
      for (const id of all)
        if (!ids[i].has(id)) problems.push(`${place.root}/families/${id}.ts: no such file`);
  }
  const lists = places.flatMap(({ root }) => [`${root}/families.ts`]);
  for (const [file, ast] of asts) {
    const taken = sources(file, ast).filter((source) => source.includes("/families/"));
    if (taken.length && !lists.includes(file) && !file.includes("/families/"))
      problems.push(`${file}: imports ${taken[0]}; only the list names a family's file`);
  }
  for (const [file, names] of Object.entries(entryPoints)) {
    const ast = asts.get(file);
    for (const name of topLevelNames(ast))
      if (!names.includes(name))
        problems.push(
          `${file}: declares ${name}; it keeps entry points and wiring, and a family's rules go in its own file`,
        );
    walk(ast, (node) => {
      if (
        (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) &&
        /^(?:visitor\.[a-z]|(?:plot|trade)-)/u.test(node.text)
      )
        problems.push(`${file}: names ${JSON.stringify(node.text)}, which is a family's own`);
      if (
        ts.isIdentifier(node) &&
        /^[a-z]+Family$/u.test(node.text) &&
        all.has(node.text.slice(0, -6))
      )
        problems.push(`${file}: names ${node.text}; it asks the list, never one family`);
    });
  }
  return problems;
}

function assertFixturesAreRejected(files) {
  const change = (file, edit) => new Map(files).set(file, edit(files.get(file)));
  const append = (file, code) => change(file, (text) => `${text}\n${code}\n`);
  for (const { root, suffix, interface: name } of places) {
    const list = `${root}/families.ts`;
    const speech = `${root}/families/speech.ts`;
    const line = 'export * from "./families/speech.js";\n';
    const without = new Map(files);
    without.delete(speech);
    const twin = new Map(files)
      .set(`${root}/families/zither.ts`, files.get(speech))
      .set(list, `${files.get(list)}export * from "./families/zither.js";\n`);
    for (const [why, planted, problem] of [
      [
        "a file the list leaves out",
        change(list, (t) => t.replace(line, "")),
        `${speech}: missing`,
      ],
      ["a listed file that is gone", without, `${list}: holds only one line`],
      ["a family listed twice", append(list, line), `${list}: holds only one line`],
      ["other code in the list", append(list, "const x = 1;"), `${list}: holds only one line`],
      ["two families with one id", twin, "zither.ts: shares the id speech with"],
      [
        "a second id in one file",
        change(speech, (t) => t.replace(`interface ${name} {`, "$& extra: 1;")),
        `${speech}: must give ${name} exactly [speech]`,
      ],
      [
        "a family that imports another",
        append(speech, 'import "./moving.js";'),
        `${speech}: imports ${root}/families/moving.ts`,
      ],
      [
        "an id that is not the file's",
        change(speech, (t) => t.replace('id: "speech"', 'id: "talk"')),
        `${speech}: must export exactly speech${suffix}`,
      ],
    ])
      assert(
        visitorFamilyProblems(planted).some((found) => found.includes(problem)),
        `the visitor family check must refuse ${why} (${root})`,
      );
  }
  const lone = new Map(files);
  lone.delete(`${application}/visitor/families/plots.ts`);
  assert(
    visitorFamilyProblems(lone).includes(`${application}/visitor/families/plots.ts: no such file`),
    "the visitor family check must refuse a family in one package only",
  );
  for (const file of Object.keys(entryPoints))
    for (const [why, code, problem] of [
      ["a rule", "function decideFishing() {}", "declares decideFishing"],
      ["a family's command", 'executeX("visitor.say");', 'names "visitor.say"'],
      ["a family's action", 'executeX("plot-claim");', 'names "plot-claim"'],
      ["one family by name", "executeX(speechFamily);", "names speechFamily"],
      ["a family's file", 'import "./visitor/families/speech.js";', "only the list names"],
    ])
      assert(
        visitorFamilyProblems(append(file, code)).some(
          (found) => found.startsWith(file) && found.includes(problem),
        ),
        `the visitor family check must refuse ${why} in ${file}`,
      );
}

export async function checkVisitorFamilies(root) {
  const files = new Map();
  for (const source of [kernel, application, guest])
    for (const entry of await readdir(path.join(root, source), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
      const absolute = path.join(entry.parentPath, entry.name);
      const file = path.relative(root, absolute).split(path.sep).join("/");
      files.set(file, await readFile(absolute, "utf8"));
    }
  const problems = visitorFamilyProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  assertFixturesAreRejected(files);
  const counts = places.map(
    ({ root: place }) =>
      `${[...files.keys()].filter((file) => file.startsWith(`${place}/families/`)).length} in ${place}`,
  );
  console.log(`visitor families: ${counts.join(", ")}; each listed once, none reads another`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await checkVisitorFamilies(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
