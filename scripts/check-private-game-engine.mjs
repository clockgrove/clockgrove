#!/usr/bin/env node
// The private-game engine only shrinks (issue 2163): new rules for games go in the living path
// (CONTRIBUTING.md). scripts/private-game-engine.json records, once, the engine's and its store's
// files, each with the kinds of act and the stored fields it declares. Refused, naming the file:
//
// - a file, act or field that the list does not hold, or that the base commit no longer had;
// - a list that holds anything the base commit's list did not.
//
// The types say what an act and a stored field are, so a fix to the code between them passes. Two
// places have no such type and are read as written: the cave's moves, and what a file of the store
// gives JSON.stringify, traced back through its own functions and variables. A type from another
// package is one name here: what the kernel adds to it is the living path's.
//
//   node scripts/check-private-game-engine.mjs [root]            checks (`pnpm check` runs it)
//   node scripts/check-private-game-engine.mjs [root] --shrink   drops what is gone from the list

import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { baseCommit, git } from "./check-test-budget.mjs";
import { textsAt } from "./contract-drift.mjs";

export const LIST = "scripts/private-game-engine.json";
const ENGINE = "packages/simulator/src/";
const HOST = "apps/runtime/src/";
const STORE = `${HOST}private-game-store.ts`;
const INDEX = `${ENGINE}index.ts`;
const SIMULATOR = "@clockgrove/simulator";
const DIRECTORIES = [ENGINE, HOST, "apps/runtime/local/"];
const TOOLS = [
  "packages/create-clockgrove/",
  "packages/simulator/cli/",
  "packages/world-toolchain/",
  "scripts/browser-host/",
  "templates/game-target/",
];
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
// The port to the games' database, which the store's files open or write through.
const GAME_SQL = /\bGameSql\b/u;

// Where the kinds of act are declared, and the types and functions whose values are stored: the
// journal, a game's position, a table's record and what the store writes as JSON.
const ACTS = [
  [`${ENGINE}private-game.ts`, "GameAction"],
  [`${ENGINE}expedition-session.ts`, "ExpeditionCommand"],
  [`${ENGINE}played-elements.ts`, "PlayedAct"],
  [`${ENGINE}elements.ts`, "ElementAct"],
  [`${ENGINE}word.ts`, "WordAct"],
];
// The cave's moves have no type of their own: each is an object with the command a visitor types as
// its `action` and the typed one as its `key`.
const MOVES = `${ENGINE}cave.ts`;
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

const treeOf = (file, text) => parseSource(file, text);

/** Where `file` imports `from`: a path, the simulator's index, or nothing for another package. */
function targetOf(file, from) {
  if (from === SIMULATOR) return INDEX;
  if (!from.startsWith(".")) return undefined;
  const target = path.posix.join(path.posix.dirname(file), from);
  return target.replace(/\.([cm]?)js(x?)$/u, ".$1ts$2");
}

/** The files `file` loads; through the simulator's index, those of the names it takes there. */
function importsOf(file, files) {
  const direct = (from) =>
    ts
      .preProcessFile(files.get(from))
      .importedFiles.map(({ fileName }) => targetOf(from, fileName))
      .filter((name) => files.has(name));
  const loaded = direct(file);
  if (file.startsWith(ENGINE) || !loaded.includes(INDEX)) return loaded;
  const taken = new Set();
  let all = false;
  for (const statement of treeOf(file, files.get(file)).statements) {
    if (statement.moduleSpecifier?.text !== SIMULATOR) continue;
    const names = statement.importClause?.namedBindings ?? statement.exportClause;
    if (names?.elements)
      for (const element of names.elements) taken.add((element.propertyName ?? element.name).text);
    else all = true;
  }
  const through = treeOf(INDEX, files.get(INDEX)).statements.flatMap((statement) => {
    const target = statement.moduleSpecifier && targetOf(INDEX, statement.moduleSpecifier.text);
    const names = statement.exportClause?.elements;
    const wanted = all || !names || names.some((element) => taken.has(element.name.text));
    return files.has(target) && wanted ? [target] : [];
  });
  return [...loaded, ...through];
}

/**
 * The engine's files in `files`: those `known`, and any that has an engine file's name, imports the
 * engine, is imported by it or opens the games' database. `before` has the base commit's files: one
 * of the runtime's own that the engine imports, or starts to, is no new file.
 */
function engineFiles(files, known, before) {
  const engine = new Set(known.filter((file) => files.has(file)));
  const read = new Map();
  const imports = (file) => {
    if (!read.has(file)) read.set(file, importsOf(file, files));
    return read.get(file);
  };
  const loaded = (file) => [...engine].some((from) => imports(from).includes(file));
  const joins = (file) => {
    if (NAMED.test(file) || GAME_SQL.test(files.get(file))) return true;
    if (!file.startsWith(ENGINE)) return !before.has(file) && loaded(file);
    return loaded(file) || imports(file).some((name) => engine.has(name) || name === INDEX);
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
/** An expression without the parentheses and type claims around it. */
function bare(node) {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  )
    node = node.expression;
  return node;
}
/** The block, function or file a declaration is known in. */
function scopeOf(declaration) {
  let scope = declaration.parent;
  while (!ts.isBlock(scope) && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope))
    scope = scope.parent;
  return scope;
}
/** The properties that lead to `name` in the pattern that declares it: none for a plain name. */
function pathTo(names, name) {
  if (ts.isIdentifier(names)) return [];
  for (const element of names.elements)
    if (element.name) {
      if (ts.isIdentifier(element.name) && element.name.text !== name) continue;
      const inner = pathTo(element.name, name);
      if (!inner) continue;
      if (element.dotDotDotToken || ts.isArrayBindingPattern(names)) return inner;
      return [(element.propertyName ?? element.name).text, ...inner];
    }
  return undefined;
}
/** The variable, parameter or function within the file's functions that `identifier` names. */
function local(identifier) {
  const holds = (names) =>
    ts.isIdentifier(names)
      ? names.text === identifier.text
      : names.elements.some((element) => element.name && holds(element.name));
  for (let scope = identifier.parent; !ts.isSourceFile(scope); scope = scope.parent) {
    const lists = [scope.initializer, ...(scope.statements ?? []).map((s) => s.declarationList)];
    const declarations = [
      ...(scope.parameters ?? []),
      ...lists.flatMap((list) => list?.declarations ?? []),
      ...(scope.statements ?? []).filter(ts.isFunctionDeclaration),
    ];
    const own = declarations.find(({ name }) => name && holds(name));
    if (own) return own;
  }
  return undefined;
}

/** The acts and stored fields the `engine`'s files declare, by file, and each of ACTS and STORED that is gone. */
function declared(files, engine) {
  const found = new Map([...engine].map((file) => [file, { acts: new Set(), fields: new Set() }]));
  const trees = new Map();
  const tree = (file) => {
    if (!trees.has(file)) trees.set(file, treeOf(file, files.get(file)));
    return trees.get(file);
  };

  /** Where the engine declares `name`, as `file` knows it; nothing for another package's. */
  function resolve(file, name, seen = new Set()) {
    const known = engine.has(file) || (file === INDEX && files.has(file));
    if (!known || seen.has(`${file} ${name}`)) return [];
    seen.add(`${file} ${name}`);
    const nodes = [];
    const elsewhere = [];
    for (const statement of tree(file).statements) {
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
      const target = targetOf(file, from);
      return target ? resolve(target, original, seen) : [];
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

  /** The commands of the moves a file makes, each as it is written there. */
  function moves(file) {
    const add = (name) => found.get(file).acts.add(name);
    const command = (value, seen) => {
      const node = bare(value);
      if (ts.isConditionalExpression(node))
        for (const arm of [node.whenTrue, node.whenFalse]) command(arm, seen);
      else if (ts.isStringLiteralLike(node)) add(node.text);
      else if (ts.isTemplateExpression(node))
        add(
          `\`${node.head.text}${node.templateSpans.map(({ literal }) => `\${string}${literal.text}`).join("")}\``,
        );
      else if (ts.isPropertyAccessExpression(node) && /^(?:action|key)$/u.test(node.name.text))
        return; // Another move's own.
      else {
        const own = ts.isIdentifier(node) && !seen.has(node.text) && local(node);
        if (own && ts.isFunctionLike(own)) return; // A function named so, no command.
        const made = own?.initializer;
        if (made) command(made, new Set([...seen, node.text]));
        else add(squeezed(node));
      }
    };
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node))
        for (const property of node.properties)
          if (property.name && /^(?:action|key)$/u.test(nameOf(property)))
            command(property.initializer ?? property.name, new Set());
      ts.forEachChild(node, visit);
    };
    visit(tree(file));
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
    } else if (ts.isIndexedAccessTypeNode(node) && typed(file, node, at, [])) return;
    else if (ts.isTypeQueryNode(node)) follow(file, squeezed(node.exprName));
    else if (!ts.isFunctionTypeNode(node))
      ts.forEachChild(node, (child) => stored(file, child, at));
  }
  /** Follows what `path` names within a type, all of it when empty; false when that is not the engine's. */
  function typed(file, node, at, path, depth = 0) {
    const go = (next, rest = path) => typed(file, next, at, rest, depth + 1);
    if (depth > 20) return false;
    if (ts.isIndexedAccessTypeNode(node)) {
      const name = ts.isLiteralTypeNode(node.indexType) && node.indexType.literal.text;
      return name ? go(node.objectType, [name, ...path]) : false;
    }
    if (path.length === 0) {
      stored(file, node, at);
      return true;
    }
    if (ts.isParenthesizedTypeNode(node)) return go(node.type);
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node))
      return node.types.map((type) => go(type)).some(Boolean);
    if (ts.isTypeLiteralNode(node)) return within(file, node, at, path, depth);
    if (!ts.isTypeReferenceNode(node)) return false;
    const type = squeezed(node.typeName);
    const [given] = node.typeArguments ?? [];
    if (/^(?:NonNullable|Readonly|Partial|Required|Pick|Omit|Extract|Exclude)$/u.test(type))
      return go(given);
    if (type === "ReturnType" && ts.isTypeQueryNode(given)) {
      const made = resolve(file, squeezed(given.exprName));
      for (const { file: from, node: of } of made)
        returned(from, of.initializer ?? of, squeezed(given.exprName), path);
      return made.length > 0;
    }
    return resolve(file, type)
      .map(({ file: from, node: of }) =>
        of.members
          ? within(from, of, type, path, depth)
          : of.type
            ? typed(from, of.type, type, path, depth + 1)
            : false,
      )
      .some(Boolean);
  }
  const within = (file, { members }, at, [name, ...rest], depth) =>
    members
      .filter((member) => member.type && member.name && nameOf(member) === name)
      .map((member) => typed(file, member.type, `${at}.${name}`, rest, depth + 1) || true)
      .some(Boolean);

  /** The fields of the objects a function returns, or of what `path` names within them. */
  function returned(file, declaration, at, path = [], seen = new Map()) {
    const visit = (node) => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression)
        shape(file, node.expression, at, path, seen);
      ts.forEachChild(node, visit);
    };
    if (declaration.type) typed(file, declaration.type, at, path);
    if (!declaration.body) return;
    if (ts.isBlock(declaration.body)) ts.forEachChild(declaration.body, visit);
    else shape(file, declaration.body, at, path, seen);
  }

  /**
   * The fields `at` gets from what `path` names within a value, all of it when empty: its objects'
   * own and, in the runtime, those of what it is made from. The simulator's types say the rest.
   */
  function shape(file, value, at, path, seen) {
    const node = bare(value);
    const paths = seen.get(node) ?? new Set();
    if (path.length > 6 || paths.has(path.join("."))) return;
    seen.set(node, paths.add(path.join(".")));
    const go = (next, rest = path, name = at) => shape(file, next, name, rest, seen);
    if (ts.isObjectLiteralExpression(node)) {
      const own = path.length && node.properties.find((p) => p.name && nameOf(p) === path[0]);
      for (const property of own ? [own] : node.properties) {
        const name = path.length ? at : `${at}.${property.name && nameOf(property)}`;
        if (ts.isSpreadAssignment(property)) {
          const from = bare(property.expression);
          const source = sourceOf(from);
          if (!path.length && source) field(file, `${at} & ...${source}`);
          go(from);
        } else if (own || !path.length) {
          if (!path.length) field(file, name);
          if (ts.isFunctionLike(property)) returned(file, property, name, path.slice(1), seen);
          else go(property.initializer ?? property.name, path.slice(1), name);
        }
      }
    } else if (ts.isArrayLiteralExpression(node)) for (const element of node.elements) go(element);
    else if (ts.isSpreadElement(node) || ts.isAwaitExpression(node)) go(node.expression);
    else if (ts.isConditionalExpression(node)) {
      go(node.whenTrue);
      go(node.whenFalse);
    } else if (ts.isBinaryExpression(node)) {
      if (/^(?:\?\?|\|\|)$/u.test(node.operatorToken.getText())) go(node.left);
      if (/^(?:\?\?|\|\||&&|,|=)$/u.test(node.operatorToken.getText())) go(node.right);
    } else if (ts.isFunctionLike(node)) returned(file, node, at, path, seen);
    else if (file.startsWith(ENGINE)) return;
    else if (ts.isPropertyAccessExpression(node)) go(node.expression, [node.name.text, ...path]);
    else if (ts.isElementAccessExpression(node)) go(node.expression);
    else if (ts.isCallExpression(node)) {
      const callee = bare(node.expression);
      // The engine's own function says what it returns. Of any other: what it is called on and with.
      const own = ts.isIdentifier(callee) && (local(callee) || resolve(file, callee.text).length);
      if (own) go(callee);
      else {
        if (callee.expression) go(callee.expression);
        if (!path.length || callee.expression) for (const argument of node.arguments) go(argument);
      }
    } else if (ts.isIdentifier(node)) named(file, node, at, path, seen);
  }
  /** `shape` of what an identifier names: a function's returns, or all that a variable is given. */
  function named(file, node, at, path, seen) {
    const declaration = local(node);
    if (!declaration) {
      if (!path.length) follow(file, node.text);
      else
        for (const { file: from, node: of } of resolve(file, node.text)) {
          const made = of.initializer ?? of;
          if (ts.isFunctionLike(made)) returned(from, made, node.text, path, seen);
          else if (of.initializer) shape(from, made, node.text, path, seen);
        }
      return;
    }
    if (ts.isFunctionLike(declaration)) return returned(file, declaration, at, path, seen);
    const inside = [...pathTo(declaration.name, node.text), ...path];
    const { type, initializer } = declaration;
    // Text and numbers have no fields.
    if (type && /^(?:string|number|boolean)$/u.test(squeezed(type))) return;
    if (type) typed(file, type, at, inside);
    if (initializer) shape(file, initializer, at, inside, seen);
    assigned(file, node.text, declaration, at, path, seen);
    if (ts.isParameter(declaration)) given(file, declaration, at, inside, seen);
  }
  /** What is put into a variable after its declaration: another value, or a field of it. */
  function assigned(file, name, declaration, at, path, seen) {
    const own = (target) =>
      ts.isIdentifier(target) && target.text === name && local(target) === declaration;
    const visit = (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const to = bare(node.left);
        if (own(to)) shape(file, node.right, at, path, seen);
        else if (to.expression && own(bare(to.expression))) {
          const key = to.name?.text ?? squeezed(to.argumentExpression);
          if (!path.length) {
            field(file, `${at}.${key}`);
            shape(file, node.right, `${at}.${key}`, [], seen);
          } else if (path[0] === key) shape(file, node.right, at, path.slice(1), seen);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(scopeOf(declaration));
  }
  /** What the calls in its own file give a parameter: a type alone lets a variable hold more. */
  function given(file, parameter, at, path, seen) {
    const called = parameter.parent;
    const name = (called.name ?? called.parent.name)?.text;
    const index = called.parameters.indexOf(parameter);
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const to = local(node.expression);
        const own = !to || to === called || to.initializer === called;
        if (own && node.expression.text === name && node.arguments[index])
          shape(file, node.arguments[index], at, path, seen);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree(file));
  }
  /** The fields of each value a store's file writes as JSON, by the function that writes it. */
  function written(file) {
    const visit = (node, at) => {
      const named = ts.isFunctionLike(node) && (node.name ?? node.parent.name);
      const by = named ? squeezed(named) : at;
      if (ts.isCallExpression(node) && squeezed(node.expression) === "JSON.stringify")
        for (const value of node.arguments.slice(0, 1)) shape(file, value, by, [], new Map());
      ts.forEachChild(node, (child) => visit(child, by));
    };
    visit(tree(file), "JSON");
  }

  const gone = [];
  for (const [file, name] of ACTS.filter(([at]) => engine.has(at))) {
    const at = resolve(file, name);
    if (at.length === 0) gone.push([file, name]);
    for (const { file: from, node } of at) acts(from, node.members ? node : node.type);
  }
  for (const [file, name] of STORED.filter(([at]) => engine.has(at)))
    if (!follow(file, name)) gone.push([file, name]);
  if (engine.has(MOVES)) moves(MOVES);
  for (const file of engine)
    if (!file.startsWith(ENGINE)) {
      for (const column of columns(tree(file))) field(file, column);
      if (GAME_SQL.test(files.get(file))) written(file);
    }
  return { found, gone };
}

/** The names a file gives its own types and functions. */
const typesOf = (file, text) =>
  treeOf(file, text).statements.flatMap((statement) => statement.name?.text ?? []);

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

/**
 * What a spread value is, whatever the variables that hold it are called: its type, the call that
 * makes it or a name from elsewhere; nothing for an object or a choice, whose own fields are read.
 */
function sourceOf(value, depth = 0) {
  const node = bare(value);
  if (ts.isCallExpression(node)) return `${squeezed(node.expression)}()`;
  if (ts.isPropertyAccessExpression(node)) {
    const of = sourceOf(node.expression, depth);
    return of && `${of}.${node.name.text}`;
  }
  if (!ts.isIdentifier(node)) return undefined;
  const made = local(node);
  if (!made || ts.isFunctionLike(made) || depth > 6) return node.text;
  const inside = pathTo(made.name, node.text);
  if (!made.type && !made.initializer) return node.text;
  const of = made.type ? squeezed(made.type) : sourceOf(made.initializer, depth + 1);
  return of && [of, ...inside].join(".");
}

// An author tool must survive deletion of the engine. Follow whole modules here:
// even a named import evaluates the other exports of a mixed barrel.
async function toolProblems(root, files, engine) {
  const graph = new Map(files);
  const names = git(root, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...TOOLS,
    "packages/simulator/test/conformance/",
  ]);
  for (const file of names.split("\0").filter((name) => CODE.test(name))) {
    const source = await readFile(path.join(root, file), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (source !== undefined) graph.set(file, source);
  }
  const parents = new Map();
  for (const [file, source] of graph) {
    for (const { fileName } of ts.preProcessFile(source).importedFiles) {
      const target = targetOf(file, fileName);
      if (!target) continue;
      const resolved = graph.has(target)
        ? target
        : path.posix.join(path.posix.dirname(file), fileName);
      if (!graph.has(resolved)) continue;
      if (!parents.has(resolved)) parents.set(resolved, []);
      parents.get(resolved).push(file);
    }
  }
  const routes = new Map([...engine].map((file) => [file, file]));
  const problems = [];
  for (const [child, route] of routes) {
    for (const file of parents.get(child) ?? []) {
      if (routes.has(file)) continue;
      const chain = file + " -> " + route;
      routes.set(file, chain);
      if (TOOLS.some((dir) => file.startsWith(dir)))
        problems.push(chain + "; author tools must use the living engine");
    }
  }
  return problems;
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
/** What `left` holds twice, or some of `rights` does not hold, as `[file]` or `[file, kind, name]`. */
function beyond(left, ...rights) {
  const extra = [];
  for (const [file, entry] of Object.entries(left)) {
    if (rights.some((right) => !right[file])) extra.push([file]);
    else
      for (const kind of Object.keys(entry))
        entry[kind].forEach((name, index) => {
          const again = entry[kind].indexOf(name) !== index;
          if (again || rights.some((right) => !right[file][kind]?.includes(name)))
            extra.push([file, kind, name]);
        });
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
  const text = await readFile(path.join(root, LIST), "utf8");
  const list = JSON.parse(text);
  const dense = (json) => json.replace(/\s/gu, "");
  // JSON.parse keeps the last of two equal keys and says nothing of the first.
  if (dense(text) !== dense(JSON.stringify(list)))
    throw new Error(`${LIST}: names a file or a kind twice; the list only gets shorter`);
  const known = Object.keys(list);
  const files = await checkoutFiles(root);
  const before = filesAt(root, base);
  const engine = engineFiles(files, known, before);
  const { found, gone } = declared(files, engine);
  const now = plain(found);
  const was = plain(declared(before, new Set(known.filter((file) => before.has(file)))).found);
  const recorded = before.has(LIST) ? JSON.parse(before.get(LIST)) : list;
  // A type that went is a deletion, unless the file declares a new one that may be it renamed.
  const renamed = gone.flatMap(([file, name]) => {
    const old = new Set(before.has(file) ? typesOf(file, before.get(file)) : []);
    const fresh = typesOf(file, files.get(file)).filter((type) => !old.has(type));
    return fresh.length ? [[file, name, fresh]] : [];
  });
  const problems = [
    ...(await toolProblems(root, files, engine)),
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
        `${LIST}: adds ${kind ? `${KINDS[kind] ?? kind} ${JSON.stringify(name)} of ` : ""}${file}; the list only gets shorter`,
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
