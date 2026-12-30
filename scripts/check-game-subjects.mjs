#!/usr/bin/env node

// What a pack can declare for a private game is a file per subject, so two features that each add
// one merge side by side (packages/world-pack-sdk/docs/game-subjects.md). This holds the layout: the
// list equals the directory, each file declares its own field, and game.ts holds no subject's rules.

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { prove } from "./rule-proofs.mjs";

const source = "packages/world-pack-sdk/src";
const composer = `${source}/game.ts`;
const contract = `${source}/game/subject.ts`;
const listFile = `${source}/game/subjects.ts`;
const directory = `${source}/game/subjects/`;

// All that game.ts needs to put subjects together. `fail`, `text` and the like are how a rule
// refuses, so a rule has no way to work there.
const composerImports = new Map([
  ["./game/subject.js", undefined],
  ["./game/subjects.js", undefined],
  ["./validation/shape.js", ["compareText", "exact", "isRecord"]],
  ["./visitor-policy.js", ["VisitorPolicy"]],
]);
const composerText = ["INVALID_POLICY", "before-fields", "ordinary", ".", ""];
const composerNumbers = ["0", "1"];

const subjectName = (file) =>
  path.basename(file, ".ts").replace(/-([a-z0-9])/gu, (_, letter) => letter.toUpperCase());
const parse = (file, text) => parseSource(file, text);
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function composerProblems(text, names) {
  const problems = [];
  const ast = parse(composer, text);
  const refuse = (node, why) => {
    const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
    problems.push(`${composer}:${line}: ${why}; a subject's rules go in ${directory}`);
  };
  walk(ast, (node) => {
    if (ts.isImportDeclaration(node)) {
      const from = node.moduleSpecifier.text;
      const bindings = node.importClause?.namedBindings;
      const taken = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
      const allowed = composerImports.get(from);
      if (!composerImports.has(from)) refuse(node, `imports ${from}`);
      else if (allowed)
        for (const { name, propertyName } of taken)
          if (!allowed.includes((propertyName ?? name).text))
            refuse(node, `imports ${(propertyName ?? name).text}`);
    } else if (ts.isExportDeclaration(node)) refuse(node, "exports from another file");
    else if (ts.isModuleDeclaration(node)) refuse(node, "declares a field of the game");
    else if (ts.isThrowStatement(node)) refuse(node, "refuses by itself");
    else if (ts.isRegularExpressionLiteral(node)) refuse(node, `has a pattern, ${node.text}`);
    else if (ts.isNumericLiteral(node) && !composerNumbers.includes(node.text))
      refuse(node, `has a limit, ${node.text}`);
    else if (
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) &&
      !ts.isImportDeclaration(node.parent) &&
      !ts.isLiteralTypeNode(node.parent) &&
      !composerText.includes(node.text)
    )
      refuse(node, `has words, ${JSON.stringify(node.text)}`);
    else if (ts.isIdentifier(node) && names.includes(node.text))
      refuse(node, `names the subject ${node.text}`);
  });
  return problems;
}

/** The fields a file gives PrivateGameRules, or undefined when it does not declare it. */
function declaredFields(file, text) {
  let fields;
  walk(parse(file, text), (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === "PrivateGameRules")
      fields = [...(fields ?? []), ...node.members.map((member) => member.name?.getText())];
  });
  return fields;
}

/** Every departure from the layout in `files`, a map of repository path to text. */
export function gameSubjectProblems(files) {
  const problems = [];
  const subjects = [...files.keys()].filter((file) => file.startsWith(directory)).sort();
  for (const file of subjects)
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.ts$/u.test(file.slice(directory.length)))
      problems.push(`${file}: expected a subject's file, named in kebab case`);
  const listed = files
    .get(listFile)
    .split("\n")
    .filter((line) => line && !line.startsWith("//"));
  const expected = subjects.map(
    (file) => `export { ${subjectName(file)} } from "./subjects/${path.basename(file, ".ts")}.js";`,
  );
  for (const line of expected)
    if (!listed.includes(line)) problems.push(`${listFile}: missing ${line}`);
  for (const [i, line] of listed.entries())
    if (!expected.includes(line) || listed.indexOf(line) !== i)
      problems.push(`${listFile}: holds only one line for each subject, not ${line}`);
  for (const [file, text] of files) {
    const fields = declaredFields(file, text);
    const own = subjects.includes(file) ? [subjectName(file)] : file === contract ? [] : undefined;
    if (JSON.stringify(fields) !== JSON.stringify(own))
      problems.push(
        `${file}: ${own ? `must give PrivateGameRules exactly [${own}]` : "must not declare PrivateGameRules"}, found [${fields ?? "no declaration"}]`,
      );
  }
  problems.push(...composerProblems(files.get(composer), subjects.map(subjectName)));
  return problems;
}

function assertFixturesAreRejected(files) {
  const rain = `${directory}rain.ts`;
  const change = (file, edit) => new Map(files).set(file, edit(files.get(file)));
  const inComposer = (code) => change(composer, (text) => `${text}\n${code}\n`);
  const without = new Map(files);
  without.delete(rain);
  const listLine = 'export { rain } from "./subjects/rain.js";\n';
  for (const [name, planted, problem] of [
    ["a file the list leaves out", change(listFile, (t) => t.replace(listLine, "")), /missing/u],
    ["a listed file that is gone", without, /holds only one line/u],
    ["a subject listed twice", change(listFile, (t) => t + listLine), /holds only one line/u],
    ["other code in the list", change(listFile, (t) => `${t}const x = 1;\n`), /holds only one/u],
    [
      "a second field in a subject's file",
      change(rain, (t) => t.replace("readonly rain?", "readonly snow?: true;\n readonly rain?")),
      /exactly \[rain\], found \[snow,rain\]/u,
    ],
    [
      "a field in the shared contract",
      change(contract, (t) =>
        t.replace("interface PrivateGameRules {", "$& readonly snow?: true;"),
      ),
      /exactly \[\], found \[snow\]/u,
    ],
    [
      "a field declared from game.ts",
      inComposer('declare module "./game/subject.js" { interface PrivateGameRules { snow?: 1 } }'),
      /must not declare PrivateGameRules/u,
    ],
    ["a subject's import", inComposer('import "./game/subjects/rain.js";'), /imports \.\/game/u],
    ["a way to refuse", inComposer('import { fail } from "./errors.js";'), /imports \.\/errors/u],
    [
      "a parsing helper",
      inComposer('import { text } from "./validation/shape.js";'),
      /imports text/u,
    ],
    ["a throw", inComposer("function f(e: Error) { throw e; }"), /refuses by itself/u],
    ["a limit", inComposer("const most = 8;"), /has a limit, 8/u],
    ["a message", inComposer('const why = "at most eight";'), /has words, "at most eight"/u],
    ["a subject by property", inComposer("const r = (g: any) => g.rain;"), /names the subject r/u],
    ["a subject by string", inComposer('const r = (g: any) => g["rain"];'), /has words, "rain"/u],
  ])
    assert(
      gameSubjectProblems(planted).some((found) => problem.test(found)),
      `the game subject check must refuse ${name}`,
    );
}

export async function checkGameSubjects(root) {
  const files = new Map();
  for (const entry of await readdir(path.join(root, source), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    const file = path.relative(root, absolute).split(path.sep).join("/");
    files.set(file, await readFile(absolute, "utf8"));
  }
  const problems = gameSubjectProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  const fixtures = new Map(
    [...files].filter(
      ([file]) =>
        file === composer || file === contract || file === listFile || file.startsWith(directory),
    ),
  );
  await prove(import.meta.url, "controls", [...fixtures], () =>
    assertFixturesAreRejected(fixtures),
  );
  const count = [...files.keys()].filter((file) => file.startsWith(directory)).length;
  console.log(`game subjects: ${count} files, each listed once; game.ts holds none of their rules`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await checkGameSubjects(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
