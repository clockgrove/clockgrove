#!/usr/bin/env node
// The private-game engine only shrinks (issue 2163): new rules for games go in the living path
// (CONTRIBUTING.md). scripts/private-game-engine.json records, once, the engine's and its store's
// files, each with the kinds of act and the stored fields it declares. Refused, naming the file:
//
// - a file, act or field that the list does not hold, or that the base commit no longer had;
// - a list that holds anything the base commit's list did not.
//
// The types say what an act and a stored field are, so a fix to the code between them passes. A type
// from another package is one name here: what the kernel adds to it is the living path's.
//
//   node scripts/check-private-game-engine.mjs [root]            checks (`pnpm check` runs it)
//   node scripts/check-private-game-engine.mjs [root] --shrink   drops what is gone from the list
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { baseCommit, git } from "./check-test-budget.mjs";
import { textsAt } from "./contract-drift.mjs";

export const LIST = "scripts/private-game-engine.json";
const ENGINE = "packages/simulator/src/";
const HOST = "apps/runtime/src/";
const STORE = `${HOST}private-game-store.ts`;
const STORES = new Set([STORE, `${HOST}private-game-media-store.ts`]);
const DIRECTORIES = [ENGINE, HOST, "apps/runtime/local/"];
const CODE = /\.[cm]?[jt]sx?$/u;
const INSTEAD =
  "the private-game engine only shrinks; a new rule for games goes in the living path (CONTRIBUTING.md)";

// The simulator's files that are no part of the engine, which it may import and which may import it.
const BESIDE = new Set(
  [
    ...["away-report", "canonical-decode", "constants", "genesis", "host", "index"],
    ...["scene-projection", "verify", "scenario/bundle", "scenario/compare", "scenario/context"],
    ...["scenario/document", "scenario/engine", "scenario/index", "scenario/maintenance"],
    ...["scenario/memory-answers", "scenario/routine-diversity", "scenario/run"],
    ...["scenario/snowball-stemmers.d", "scenario/summary", "scenario/support"],
  ].map((name) => `${ENGINE}${name}.ts`),
);
const NAMED =
  /^packages\/simulator\/src\/.*(?:private-game|cave|expedition)[^/]*$|^apps\/runtime\/.*private-game[^/]*$/u;

// Where the kinds of act are declared, and the types and functions whose values are stored: the
// journal, a game's position, a table's record and what the store writes as JSON.
const ACTS = [
  [`${ENGINE}private-game.ts`, "GameAction"],
  [`${ENGINE}expedition-session.ts`, "ExpeditionCommand"],
  [`${ENGINE}played-elements.ts`, "PlayedAct"],
  [`${ENGINE}elements.ts`, "ElementAct"],
];
const STORED = [
  [`${ENGINE}private-game.ts`, "GameEvent"],
  [`${ENGINE}private-game.ts`, "Turn"],
  [`${ENGINE}private-game-world.ts`, "GameMoment"],
  [`${ENGINE}private-game-holdings.ts`, "DealStart"],
  [`${ENGINE}private-game-rounds.ts`, "RoundRecord"],
  [`${ENGINE}cave.ts`, "CaveState"],
  [`${ENGINE}cave-game.ts`, "Turn"],
  [`${ENGINE}cave-session.ts`, "CaveRecord"],
  [`${ENGINE}expedition.ts`, "ExpeditionState"],
  [`${ENGINE}expedition-session.ts`, "ExpeditionRecord"],
  [`${ENGINE}expedition-session.ts`, "Position"],
  [STORE, "StoredState"],
  [`${HOST}private-game-calls.ts`, "callNote"],
  [`${HOST}private-game-calls.ts`, "callRecord"],
  [`${HOST}private-game-calls.ts`, "completion"],
  [`${HOST}private-game-calls.ts`, "ModelCall"],
  [`${HOST}private-game-news.ts`, "NewsAgreement"],
];

function importsOf(file, files) {
  return ts.preProcessFile(files.get(file)).importedFiles.flatMap(({ fileName }) => {
    if (!fileName.startsWith(".")) return [];
    const target = path.posix.join(path.posix.dirname(file), fileName);
    const source = target.replace(/\.([cm]?)js(x?)$/u, ".$1ts$2");
    return [source, target].filter((name) => files.has(name)).slice(0, 1);
  });
}

/**
 * The engine's files in `files`: those `known`, and any that has an engine file's name, imports the
 * engine, is imported by it or opens the games' database. `before` has the base commit's files: one
 * of the runtime's own that the store starts to import is no new file.
 */
function engineFiles(files, known, before) {
  const engine = new Set(known.filter((file) => files.has(file)));
  const read = new Map();
  const imports = (file) => {
    if (!read.has(file)) read.set(file, importsOf(file, files));
    return read.get(file);
  };
  const loaded = (file) =>
    [...engine].some(
      (from) => (from.startsWith(ENGINE) || STORES.has(from)) && imports(from).includes(file),
    );
  const joins = (file) => {
    if (NAMED.test(file) || /\bGameSql\b/u.test(files.get(file))) return true;
    if (!file.startsWith(ENGINE)) return !before.has(file) && loaded(file);
    const index = `${ENGINE}index.ts`;
    return loaded(file) || imports(file).some((name) => engine.has(name) || name === index);
  };
  for (let size = -1; size !== engine.size; ) {
    size = engine.size;
    for (const file of files.keys())
      if (!engine.has(file) && !BESIDE.has(file) && joins(file)) engine.add(file);
  }
  return engine;
}

const squeezed = (node) => node.getText().replace(/\s+/gu, " ");
const nameOf = (member) => member.name.text ?? squeezed(member.name);

/** The acts and stored fields the `engine`'s files declare, by file, and each of ACTS and STORED that is gone. */
function declared(files, engine) {
  const found = new Map([...engine].map((file) => [file, { acts: new Set(), fields: new Set() }]));
  const trees = new Map();
  const treeOf = (file) => {
    if (!trees.has(file))
      trees.set(file, ts.createSourceFile(file, files.get(file), ts.ScriptTarget.Latest, true));
    return trees.get(file);
  };

  /** Where the engine declares `name`, as `file` knows it; nothing for another package's. */
  function resolve(file, name, seen = new Set()) {
    if (!engine.has(file) || seen.has(`${file} ${name}`)) return [];
    seen.add(`${file} ${name}`);
    const nodes = [];
    const elsewhere = [];
    for (const statement of treeOf(file).statements) {
      if (ts.isVariableStatement(statement))
        nodes.push(...statement.declarationList.declarations.filter((d) => nameOf(d) === name));
      else if (statement.name?.text === name) nodes.push(statement);
      const names = statement.importClause?.namedBindings ?? statement.exportClause;
      if (!statement.moduleSpecifier || !names?.elements) continue;
      for (const element of names.elements)
        if (element.name.text === name)
          elsewhere.push([
            statement.moduleSpecifier.text,
            (element.propertyName ?? element.name).text,
          ]);
    }
    if (nodes.length) return nodes.map((node) => ({ file, node }));
    return elsewhere.flatMap(([from, original]) => {
      if (!from.startsWith(".")) return [];
      const target = path.posix.join(path.posix.dirname(file), from).replace(/js$/u, "ts");
      return resolve(target, original, seen);
    });
  }

  /** The words a type or a constant list allows, each with the file that says so. */
  function words(file, node) {
    if (ts.isUnionTypeNode(node)) return node.types.flatMap((type) => words(file, type));
    if (ts.isParenthesizedTypeNode(node)) return words(file, node.type);
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal))
      return [[file, node.literal.text]];
    const query = ts.isIndexedAccessTypeNode(node) ? node.objectType : undefined;
    const list = query && ts.isParenthesizedTypeNode(query) ? query.type : query;
    const name =
      ts.isTypeReferenceNode(node) && !node.typeArguments
        ? node.typeName
        : list && ts.isTypeQueryNode(list)
          ? list.exprName
          : undefined;
    const said = resolve(file, name?.text).flatMap((at) => {
      if (at.node.type && ts.isTypeAliasDeclaration(at.node)) return words(at.file, at.node.type);
      const values = [];
      const visit = (child) => {
        if (ts.isStringLiteral(child)) values.push([at.file, child.text]);
        ts.forEachChild(child, visit);
      };
      if (at.node.initializer) visit(at.node.initializer);
      return values;
    });
    return said.length ? said : [[file, squeezed(node)]];
  }
  const kinds = (file, node) => {
    const kind = node.members.find((member) => member.name && nameOf(member) === "kind");
    return kind?.type ? words(file, kind.type) : [];
  };

  function acts(file, node, seen = new Set()) {
    const add = ([from, name]) => found.get(from).acts.add(name);
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node))
      for (const type of node.types) acts(file, type, seen);
    else if (ts.isParenthesizedTypeNode(node)) acts(file, node.type, seen);
    else if (node.members) kinds(file, node).forEach(add);
    else {
      const at = ts.isTypeReferenceNode(node) ? resolve(file, node.typeName.text) : [];
      if (at.length === 0) words(file, node).forEach(add);
      for (const { file: from, node: type } of at)
        if (!seen.has(type)) acts(from, type.members ? type : type.type, seen.add(type));
    }
  }

  const visited = new Set();
  function follow(file, name) {
    const at = resolve(file, name);
    for (const { file: from, node } of at) {
      if (visited.has(node)) continue;
      visited.add(node);
      const made = node.initializer ?? node;
      if (ts.isFunctionLike(made)) returned(from, made, name);
      else if (ts.isInterfaceDeclaration(node)) {
        for (const parent of node.heritageClauses?.flatMap(({ types }) => types) ?? [])
          joined(from, parent, name);
        members(from, node, name);
      } else if (ts.isTypeAliasDeclaration(node)) stored(from, node.type, name);
    }
    return at.length > 0;
  }
  const field = (file, name) => found.get(file).fields.add(name);
  /** A type joined to a stored one: the engine's own is followed, another package's is a name. */
  function joined(file, node, at) {
    const name = node.expression ?? node.typeName;
    const own = ts.isIdentifier(name) && follow(file, name.text);
    if (!own && !node.typeArguments) field(file, `${at} & ${squeezed(node)}`);
    for (const type of node.typeArguments ?? []) stored(file, type, at);
  }
  function members(file, node, at) {
    const arms = kinds(file, node).map(([, kind]) => `${at}[${kind}]`);
    for (const arm of arms.length ? arms : [at])
      for (const member of node.members) {
        const name = `${arm}.${member.name ? nameOf(member) : "[]"}`;
        field(file, name);
        if (member.type) stored(file, member.type, name);
      }
  }
  function stored(file, node, at) {
    if (ts.isTypeLiteralNode(node)) members(file, node, at);
    else if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node))
      for (const type of node.types)
        if (ts.isTypeReferenceNode(type)) joined(file, type, at);
        else stored(file, type, at);
    else if (ts.isTypeReferenceNode(node)) {
      follow(file, squeezed(node.typeName));
      // The second argument of these picks from the first and adds nothing.
      const picks = /^(?:Extract|Exclude|Pick|Omit)$/u.test(squeezed(node.typeName));
      const given = node.typeArguments ?? [];
      for (const type of picks ? given.slice(0, 1) : given) stored(file, type, at);
    } else if (ts.isTypeQueryNode(node)) follow(file, squeezed(node.exprName));
    else if (!ts.isFunctionTypeNode(node))
      ts.forEachChild(node, (child) => stored(file, child, at));
  }
  /** The fields of the objects a function returns. */
  function returned(file, declaration, at) {
    const object = (value) => {
      if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)) object(value.expression);
      else if (ts.isObjectLiteralExpression(value))
        for (const property of value.properties)
          field(
            file,
            `${at}${property.name ? `.${nameOf(property)}` : ` & ${squeezed(property)}`}`,
          );
    };
    const visit = (node) => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) object(node.expression);
      ts.forEachChild(node, visit);
    };
    if (declaration.type) stored(file, declaration.type, at);
    if (!declaration.body) return;
    if (ts.isBlock(declaration.body)) visit(declaration.body);
    else object(declaration.body);
  }

  const gone = [];
  for (const [file, name] of ACTS.filter(([at]) => engine.has(at))) {
    const at = resolve(file, name);
    if (at.length === 0) gone.push([file, name]);
    for (const { file: from, node } of at) acts(from, node.members ? node : node.type);
  }
  for (const [file, name] of STORED.filter(([at]) => engine.has(at)))
    if (!follow(file, name)) gone.push([file, name]);
  for (const file of engine)
    if (!file.startsWith(ENGINE)) for (const column of columns(treeOf(file))) field(file, column);
  return { found, gone };
}

/** The names a file gives its own types and functions. */
const typesOf = (text) =>
  ts
    .createSourceFile("types.ts", text, ts.ScriptTarget.Latest, true)
    .statements.flatMap((statement) => statement.name?.text ?? []);

/** Each column of the tables a file's SQL creates or alters, as SQLite itself reads it. */
function columns(tree) {
  const db = new DatabaseSync(":memory:");
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const sql = (node.text ?? node.getText().slice(1, -1)).replace(/--.*$/gmu, "");
      for (const [statement] of sql.matchAll(
        /\b(?:CREATE\s+(?:TEMP\w*\s+|VIRTUAL\s+)?|ALTER\s+)TABLE\b[^;]*/giu,
      ))
        try {
          db.exec(statement);
        } catch (error) {
          throw new Error(`${tree.fileName}: cannot read ${statement.trim()}: ${error.message}`);
        }
    }
    ts.forEachChild(node, visit);
  };
  try {
    visit(tree);
    const tables =
      "SELECT m.name AS t, c.name AS c FROM sqlite_schema m, pragma_table_info(m.name) c";
    return db
      .prepare(`${tables} WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'`)
      .all()
      .map(({ t, c }) => `${t}.${c}`);
  } finally {
    db.close();
  }
}

async function checkoutFiles(root) {
  const files = new Map();
  for (const directory of DIRECTORIES)
    for (const name of await readdir(path.join(root, directory), { recursive: true }).catch(
      () => [],
    )) {
      const file = `${directory}${name.split(path.sep).join("/")}`;
      if (CODE.test(file)) files.set(file, await readFile(path.join(root, file), "utf8"));
    }
  return files;
}

function filesAt(root, commit) {
  const names = git(root, ["ls-tree", "-rz", "--name-only", commit, "--", ...DIRECTORIES]);
  const code = names.split("\0").filter((name) => CODE.test(name));
  return new Map(Object.entries(textsAt(root, commit, [...code, LIST])));
}

const KINDS = { acts: "the act", fields: "the stored field" };
/** What `left` holds and some of `rights` does not, as `[file]` or `[file, kind, name]`. */
function beyond(left, ...rights) {
  const extra = [];
  for (const [file, entry] of Object.entries(left)) {
    if (rights.some((right) => !right[file])) extra.push([file]);
    else
      for (const kind of Object.keys(KINDS))
        for (const name of entry[kind] ?? [])
          if (rights.some((right) => !right[file][kind]?.includes(name)))
            extra.push([file, kind, name]);
  }
  return extra;
}
const plain = (found) =>
  Object.fromEntries(
    [...found]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([file, { acts, fields }]) => [
        file,
        {
          ...(acts.size && { acts: [...acts].sort() }),
          ...(fields.size && { fields: [...fields].sort() }),
        },
      ]),
  );

/** Every departure from the freeze in the checkout at `root`, uncommitted files included. */
export async function privateGameEngineProblems(root) {
  const base = baseCommit(root);
  if (!base)
    throw new Error(
      "private-game engine: no base commit to compare with; fetch origin/main or set CONTRACT_BASE_COMMIT",
    );
  const list = JSON.parse(await readFile(path.join(root, LIST), "utf8"));
  const known = Object.keys(list);
  const files = await checkoutFiles(root);
  const before = filesAt(root, base);
  const { found, gone } = declared(files, engineFiles(files, known, before));
  const now = plain(found);
  const was = plain(declared(before, new Set(known.filter((file) => before.has(file)))).found);
  const recorded = before.has(LIST) ? JSON.parse(before.get(LIST)) : list;
  // A type that went is a deletion, unless the file declares a new one that may be it renamed.
  const renamed = gone.flatMap(([file, name]) => {
    const old = new Set(before.has(file) ? typesOf(before.get(file)) : []);
    const fresh = typesOf(files.get(file)).filter((type) => !old.has(type));
    return fresh.length ? [[file, name, fresh]] : [];
  });
  const problems = [
    ...renamed.map(
      ([file, name, fresh]) =>
        `${file}: ${name} is gone and ${fresh.join(", ")} is new; keep the name ${name}, by which this check finds acts and stored fields`,
    ),
    ...beyond(now, list, was).map(
      ([file, kind, name]) =>
        `${file}: ${kind ? `adds ${KINDS[kind]} ${JSON.stringify(name)}` : "is a new file of the engine"}; ${INSTEAD}`,
    ),
    ...beyond(list, recorded).map(
      ([file, kind, name]) =>
        `${LIST}: adds ${kind ? `${KINDS[kind]} ${JSON.stringify(name)} of ` : ""}${file}; the list only gets shorter`,
    ),
  ];
  return { problems, list, now };
}

export async function checkPrivateGameEngine(root) {
  const { problems, list, now } = await privateGameEngineProblems(root);
  if (problems.length) throw new Error(problems.join("\n"));
  const stale = beyond(list, now).length;
  console.log(
    `private-game engine: ${Object.keys(now).length} files, nothing added${stale ? `; ${stale} listed entries are gone, and --shrink drops them` : ""}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const shrink = process.argv.includes("--shrink");
  const given = process.argv.slice(2).find((argument) => argument !== "--shrink");
  const root = path.resolve(given ?? path.join(import.meta.dirname, ".."));
  if (shrink) {
    const { list, now } = await privateGameEngineProblems(root);
    const kept = Object.entries(list).flatMap(([file, entry]) => {
      if (!now[file]) return [];
      const left = Object.entries(entry)
        .map(([kind, names]) => [kind, names.filter((name) => now[file][kind]?.includes(name))])
        .filter(([, names]) => names.length);
      return [[file, Object.fromEntries(left)]];
    });
    await writeFile(
      path.join(root, LIST),
      `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`,
    );
  } else
    try {
      await checkPrivateGameEngine(root);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
}
