#!/usr/bin/env node

// Each group of the server's routes has a file of its own, so two features that each add one merge
// side by side (apps/runtime/docs/routes.md). This holds the layout: the list equals its directory,
// each file declares its own id, no group reads another, and what only one group uses stays out of
// the files every group shares.

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { prove } from "./rule-proofs.mjs";

const source = "apps/runtime/src";
const root = `${source}/routes`;
const worker = `${source}/worker.ts`;
const list = `${root}/groups.ts`;
const directory = `${root}/groups/`;

/** What the groups' files add to, and the file that declares each one empty. */
const merged = {
  RouteGroups: `${root}/group.ts`,
  RouteBindings: `${root}/group.ts`,
  VisitorReads: `${root}/visitor-read.ts`,
};

/** Ports of one group that worker.ts held before the groups had files. A new one goes in its group. */
const earlierPorts = new Set(
  `activations actorHousehold authoringWorkflow bringing bringingCap changeViewedSpace cognition
  connectionTickets decisionCognition fastForwardPreview flashback forkPreviewPair getSpace
  graphTraversal identityLinking ingestion ingestionDeletion inspector journalPages mcp
  mcpStrictlyPublic openedMedia policyBindingRetire policyBindings prepareConversationPartition
  preparePreviewExperiment previewActivity previewComparison privateWorlds readActorMute
  ruleFirings runtimeState sceneConnection startAuthoringWorkflow usage usageAdmissionHooks
  usageBudgets usageWebhooks viewTrace worldDirectory worldModes worldNews worldOffers
  worldReadiness`.split(/\s+/u),
);

// The planted defects each change one file, so every other file's reading is kept.
const kept = new Map();
function parse(file, text) {
  const last = kept.get(file);
  if (last?.text === text) return last;
  const ast = parseSource(file, text);
  if (!last) kept.set(file, ast);
  return ast;
}
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
const idOf = (file) => path.basename(file, ".ts");
const nameOf = (member) => member.name?.getText();

/** Each module a file names, as a repository path where it is one, and whether only for types. */
function imports(file, ast) {
  const found = [];
  walk(ast, (node) => {
    const from =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : undefined;
    if (!from || !ts.isStringLiteralLike(from) || !from.text.startsWith(".")) return;
    const named = node.importClause?.namedBindings;
    found.push({
      from: path.posix.join(path.posix.dirname(file), from.text).replace(/\.js$/u, ".ts"),
      typeOnly:
        node.importClause?.isTypeOnly === true ||
        (named?.elements?.length > 0 && named.elements.every(({ isTypeOnly }) => isTypeOnly)),
    });
  });
  return found;
}

/** The members a file gives an interface, or undefined when it doesn't declare it. */
function membersOf(ast, name) {
  let members;
  walk(ast, (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name)
      members = [...(members ?? []), ...node.members];
  });
  return members;
}

const names = (node) => {
  const found = new Set();
  walk(node, (part) => {
    if (ts.isIdentifier(part)) found.add(part.text);
  });
  return found;
};

function listProblems(files, own) {
  const listed = files
    .get(list)
    .split("\n")
    .filter((line) => line && !line.startsWith("//"));
  const expected = own.map((file) => `export * from "./groups/${idOf(file)}.js";`);
  return [
    ...own.flatMap((file, i) =>
      listed.includes(expected[i]) ? [] : [`${file}: missing from ${list}`],
    ),
    ...listed.flatMap((line, i) =>
      expected.includes(line) && listed.indexOf(line) === i
        ? []
        : [`${list}: holds only one line for each group's file, not ${line}`],
    ),
  ];
}

function groupProblems(file, ast) {
  const problems = [];
  const id = idOf(file);
  if (!/^[a-z][a-z0-9]*\.ts$/u.test(file.slice(directory.length)))
    problems.push(`${file}: expected a group's file, named by its id in lower case`);
  const exported = ast.statements.filter(
    (node) =>
      ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node) ||
      node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword),
  );
  const constant =
    exported.length === 1 && ts.isVariableStatement(exported[0])
      ? exported[0].declarationList.declarations
      : [];
  const stated =
    constant[0]?.initializer &&
    ts.isObjectLiteralExpression(constant[0].initializer) &&
    constant[0].initializer.properties.find((item) => nameOf(item) === "id")?.initializer?.text;
  if (constant.length !== 1 || nameOf(constant[0]) !== `${id}Routes` || stated !== id)
    problems.push(`${file}: must export only ${id}Routes, whose id is "${id}"`);
  const ids = membersOf(ast, "RouteGroups")?.map(nameOf);
  if (JSON.stringify(ids) !== JSON.stringify([id]))
    problems.push(`${file}: must give RouteGroups exactly [${id}], found [${ids ?? ""}]`);
  for (const { from, typeOnly } of imports(file, ast)) {
    if (from.startsWith(directory) || from === list || from === `${root}/registered.ts`)
      problems.push(`${file}: imports ${from}; what groups share is a file beside ${list}`);
    if (from === worker && !typeOnly)
      problems.push(`${file}: takes a value from ${worker}; it may take only types`);
  }
  return problems;
}

/** What only one group uses, found in worker.ts: its paths, its steps, its ports and its reads. */
function workerProblems(asts, own) {
  const problems = [];
  const ast = asts.get(worker);
  const server = ast.statements.find(
    (node) => ts.isClassDeclaration(node) && node.name.text === "RuntimeWorker",
  );
  const readers = [...asts].filter(([file]) => file.startsWith(`${root}/`));
  const used = new Map(readers.map(([file, tree]) => [file, names(tree)]));
  const usersOf = (name) => own.filter((file) => used.get(file).has(name));
  // A name shared by the files beside the list serves every group that uses them.
  const shared = (name) =>
    readers.some(
      ([file]) => !own.includes(file) && file !== `${root}/group.ts` && used.get(file).has(name),
    );
  const inServer = names(server);
  for (const member of server.members) {
    const name = nameOf(member);
    if (!name || !ts.isMethodDeclaration(member)) continue;
    const users = usersOf(name);
    const called = server.members.some((other) => other !== member && names(other).has(name));
    if (users.length === 1 && !called && !shared(name))
      problems.push(`${worker}: ${name} serves only ${users[0]}; it goes in that file`);
  }
  const ports = membersOf(ast, "RuntimeOwnerBindings") ?? [];
  for (const port of ports) {
    const name = nameOf(port);
    const users = usersOf(name);
    if (users.length === 1 && !inServer.has(name) && !shared(name) && !earlierPorts.has(name))
      problems.push(
        `${worker}: the port ${name} serves only ${users[0]}; that file adds it to RouteBindings`,
      );
  }
  const commands = ports.find((port) => nameOf(port) === "worldCommands");
  walk(commands, (node) => {
    if (!ts.isTypeLiteralNode(node) || node.parent.parent !== commands) return;
    for (const member of node.members)
      if (!inServer.has(nameOf(member)))
        problems.push(
          `${worker}: ${nameOf(member)} is read only by routes; its group adds it to VisitorReads`,
        );
  });
  return problems;
}

/** Every departure from the layout in `files`, a map of repository path to text. */
export function routeGroupProblems(files) {
  const asts = new Map([...files].map(([file, text]) => [file, parse(file, text)]));
  const own = [...files.keys()].filter((file) => file.startsWith(directory)).sort();
  const problems = [
    ...listProblems(files, own),
    ...own.flatMap((file) => groupProblems(file, asts.get(file))),
    ...workerProblems(asts, own),
  ];
  for (const [file, ast] of asts) {
    if (own.includes(file)) continue;
    for (const [name, home] of Object.entries(merged)) {
      const members = membersOf(ast, name);
      if (members && (file !== home || members.length > 0))
        problems.push(`${file}: adds to ${name}; only a group's own file does`);
    }
    for (const { from } of imports(file, ast))
      if (from.startsWith(directory) && file !== list)
        problems.push(`${file}: imports ${from}; only ${list} names a group's file`);
    walk(ast, (node) => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && node.text.startsWith("/v1/"))
        problems.push(`${file}: names the path ${node.text}, which goes in its group's file`);
      if (ts.isImportSpecifier(node) && /_ROUTES?$/u.test((node.propertyName ?? node.name).text))
        problems.push(`${file}: imports ${node.getText()}; a path goes in its group's file`);
    });
  }
  return problems;
}

function assertFixturesAreRejected(files) {
  const change = (file, from, to) => {
    const text = files.get(file);
    assert(text.includes(from), `${file}: the route group check plants its defects at ${from}`);
    return new Map(files).set(
      file,
      text.replace(from, () => to),
    );
  };
  const append = (file, code) => new Map(files).set(file, `${files.get(file)}\n${code}\n`);
  const news = `${directory}news.ts`;
  const line = 'export * from "./groups/news.js";\n';
  const without = new Map(files);
  without.delete(news);
  const inWorker = (code) =>
    change(worker, "  private async route(", `${code}\n  private async route(`);
  const inBindings = (code) =>
    change(worker, "  getSpace(routeName", `${code}\n  getSpace(routeName`);
  const inNews = (map, code) => map.set(news, `${files.get(news)}\n${code}\n`);
  for (const [why, planted, problem] of [
    ["a file the list leaves out", change(list, line, ""), `${news}: missing from`],
    ["a listed file that is gone", without, `${list}: holds only one line`],
    ["a group listed twice", append(list, line), `${list}: holds only one line`],
    ["other code in the list", append(list, "const x = 1;"), `${list}: holds only one line`],
    [
      "an id that is not the file's",
      change(news, 'id: "news"', 'id: "post"'),
      `${news}: must export`,
    ],
    ["a second export", append(news, "export const other = 1;"), `${news}: must export only`],
    ["a second id", change(news, "news: true;", "news: true; x: true;"), `${news}: must give`],
    ["a group that imports another", append(news, 'import "./plots.js";'), `${news}: imports`],
    [
      "a group that runs the worker's code",
      append(news, 'import { RuntimeWorker } from "../../worker.js";'),
      `${news}: takes a value from ${worker}`,
    ],
    ["a path in the worker", append(worker, 'f("/v1/runtime/x");'), `${worker}: names the path`],
    [
      "a path's constant in the worker",
      append(worker, 'import { X_ROUTE } from "./x.js";'),
      `${worker}: imports X_ROUTE`,
    ],
    [
      "a group's file named by the worker",
      append(worker, 'import "./routes/groups/news.js";'),
      `${worker}: imports ${news}`,
    ],
    [
      "one group's handler in the worker",
      inNews(inWorker("  async plantedStep() {}"), "server.plantedStep();"),
      `${worker}: plantedStep serves only ${news}`,
    ],
    [
      "one group's port in the worker",
      inNews(inBindings("  readonly plantedPort?: unknown;"), "server.bindings.plantedPort;"),
      `${worker}: the port plantedPort serves only ${news}`,
    ],
    [
      "one group's read in the worker",
      change(worker, "VisitorReads & {", "VisitorReads & { plantedRead?(): void;"),
      `${worker}: plantedRead is read only by routes`,
    ],
    [
      "a read in the shared file",
      append(merged.VisitorReads, "interface VisitorReads { x?(): void }"),
      `${merged.VisitorReads}: adds to VisitorReads`,
    ],
  ])
    assert(
      routeGroupProblems(planted).some((found) => found.startsWith(problem)),
      `the route group check must refuse ${why}`,
    );
}

export async function checkRouteGroups(repository) {
  const files = new Map();
  for (const entry of await readdir(path.join(repository, root), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    const file = path.relative(repository, absolute).split(path.sep).join("/");
    files.set(file, await readFile(absolute, "utf8"));
  }
  files.set(worker, await readFile(path.join(repository, worker), "utf8"));
  const problems = routeGroupProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  await prove(import.meta.url, "controls", [...files], () => assertFixturesAreRejected(files));
  const count = [...files.keys()].filter((file) => file.startsWith(directory)).length;
  console.log(`route groups: ${count}, each listed once, none reads another`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await checkRouteGroups(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
