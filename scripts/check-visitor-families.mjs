#!/usr/bin/env node

// Each family of visitor act has a file in the kernel and one in the application, so two features
// that each add one merge side by side (packages/kernel/docs/visitor-families.md). This holds the
// layout: a family is a file, listed by scripts/source-lists.mjs, each file declares its own id, no
// family reads another,
// and the long files the families came from, with the code that builds a look, hold none of their
// rules.

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { contents, prove } from "./rule-proofs.mjs";
import { familyList } from "./source-lists.mjs";

const kernel = "packages/kernel/src";
const application = "packages/application/src";
const guest = "apps/runtime/src/guest-tools";
const looks = "apps/runtime/src/visitor-looks";

/** `interface` is what a family's file extends; `suffix` ends the constant it exports. */
const places = [
  { root: `${kernel}/visitor`, interface: "VisitorFamilies", suffix: "Family", every: true },
  { root: `${application}/visitor`, interface: "VisitorFamilies", suffix: "Family", every: true },
  // A family with nothing to show or say has no file here.
  { root: guest, interface: "GuestFamilies", suffix: "GuestFamily", every: false },
  // Nor here a family that adds nothing to a player's look.
  { root: looks, interface: "LookFamilies", suffix: "LookFamily", every: false },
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
    "executePlaceMessage",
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
  ],
  [`${guest}/shared-play.ts`]: [
    "CATCH_UP_WAIT_MS",
    "COMMAND_ATTEMPTS",
    "Claim",
    "GUEST_ACTIONS",
    "NOT_SHARED",
    "RETRY_SECONDS",
    "RETRY_TYPE",
    "RUNNING",
    "SharedGuest",
    "SharedLook",
    "SharedPlay",
    "SharedRefusal",
    "Superseded",
    "WITHHELD",
    "after",
    "canonical",
    "commandRefusal",
    "defineSharedTool",
    "encoder",
    "holdsSensitiveText",
    "lookActions",
    "lookFields",
    "parsed",
    "personalDetailsHold",
    "plain",
    "refusalOf",
    "request",
    "retrySubject",
    "retryable",
    "retryableCommands",
    "sharedPlay",
    "sharedScope",
    "stringValues",
    "withOpened",
    "withheldBytes",
  ],
  [`${looks}/registered.ts`]: [
    "OwnerReads",
    "glancedThings",
    "inOrder",
    "listed",
    "lookFamilies",
    "lookFields",
    "lookParts",
    "mapParts",
    "openActs",
    "ownerReads",
    "seenMap",
  ],
};

/** The one long function every shared-play tool uses, and everything it may declare or answer. */
const sharedPlay = {
  file: `${guest}/shared-play.ts`,
  name: "sharedPlay",
  holds: [
    "act",
    "admission",
    "ask",
    "authorizedScope",
    "call",
    "charge",
    "command",
    "delivered",
    "eventScope",
    "keyed",
    "lookAt",
    "observe",
    "observed",
    "perceptions",
    "perform",
    "placeActions",
    "refusalOf",
    "refused",
    "replay",
    "required",
    "retrySecret",
    "scopeOf",
    "send",
    "submit",
  ],
  /** All it reads of the runtime's look itself; the rest are the families' look fields. */
  look: ["spaceId", "watching"],
};

/** The long file whose class builds a look, and the interfaces only a look's families add to. */
const owner = "apps/runtime/src/world-commands.ts";
const lookInterfaces = ["LookFields", "LookReads"];

/** Its parts that build a look, and everything each takes from the file's imports and its own. */
const lookBuilders = {
  glancedLook: [
    "AuthorizationRefusedError",
    "KeptLooks",
    "LookDelivery",
    "OPEN_WITHIN_S",
    "RuntimeScope",
    "TrustedExecutionContext",
    "VISITOR_DENIED",
    "assertWorldCommandContext",
    "glancedThings",
    "isWorldWatcher",
    "recognitionHint",
    "requireVisitor",
    "sightOf",
    "standingOf",
    "this.client",
    "this.reader",
    "visitorStanding",
    "visitorView",
    "watchingFrom",
    "worldAuthorization",
  ],
  look: [
    "AuthorizationRefusedError",
    "KeptLooks",
    "LookDelivery",
    "PostgreSqlCommandOwner",
    "RuntimeScope",
    "TrustedExecutionContext",
    "VISITOR_DENIED",
    "VisitorLook",
    "readGuestPerceptions",
    "this.client",
    "this.glancedLook",
    "this.projectLook",
    "this.projectWorld",
    "this.reader",
    "this.visitorRead",
    "this.visitorSight",
  ],
  lookWithState: [
    "HydratedWorldOwner",
    "RuntimeScope",
    "TrustedExecutionContext",
    "VisitorLook",
    "this.projectLook",
    "this.visitorRead",
    "this.visitorSight",
  ],
  projectLook: [
    "PostgreSqlCommandOwner",
    "TrustedExecutionContext",
    "VisitorLook",
    "WorldState",
    "isWorldGuest",
    "lookAsVisitor",
    "lookFields",
    "publicVisitor",
    "sightOf",
    "this.client",
  ],
  sightOf: [
    "InstalledVisitorPolicy",
    "PlaceGlance",
    "VisitorView",
    "WorldPersonaId",
    "WorldState",
    "seenMap",
    "standingOf",
  ],
  standingOf: [
    "InstalledVisitorPolicy",
    "Standing",
    "VisitorView",
    "WorldPersonaId",
    "emptyVisitorSenses",
    "usesVisitorSenses",
  ],
  sightedRead: [
    "RuntimeScope",
    "SightedRead",
    "TrustedExecutionContext",
    "publicVisitor",
    "this.client",
    "this.visitorRead",
    "this.visitorSight",
  ],
  visitorSight: ["PostgreSqlCommandOwner", "sightOf", "this.reader"],
  watchingFrom: ["VisitorMap", "watcherPlace"],
};

/** What reads the world as one visitor, and who beside `lookBuilders` may ask it. */
const visitorReads = ["glancedLook", "projectLook", "sightedRead", "visitorRead", "visitorSight"];
const visitorReaders = ["constructor", "visitorMap", "visitorWorld"];

/** The packages a family's file may name, by the index each name opens. */
const packages = {
  "@clockgrove/kernel": `${kernel}/index.ts`,
  "@clockgrove/application": `${application}/index.ts`,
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
const parse = (file, text) => once("ast", file, text, () => parseSource(file, text));
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
const idOf = (file) => path.basename(file, ".ts");
const listOf = (root) => `${root}/families.list.ts`;
/** `files` with the lists of families scripts/source-lists.mjs makes of them. */
const withLists = (files) =>
  new Map([
    ...files,
    ...places.map(({ root }) => [
      listOf(root),
      familyList(
        [...files.keys()]
          .filter((file) => file.startsWith(`${root}/families/`))
          .map((file) => path.basename(file)),
      ),
    ]),
  ]);

/** The repository path a module specifier in `file` opens, or undefined outside what is read here. */
const opened = (file, from) =>
  from.startsWith(".")
    ? path.posix.join(path.posix.dirname(file), from).replace(/\.js$/u, ".ts")
    : packages[from];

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
    const source = from && ts.isStringLiteralLike(from) && opened(file, from.text);
    if (source) found.push(source);
  });
  return found;
}

/** The files whose names a file exports again, by `export … from` or by exporting an import. */
const exportedAgain = (file, ast) =>
  once("again", file, ast.text, () => {
    const imported = new Map();
    for (const node of ast.statements)
      if (ts.isImportDeclaration(node))
        walk(node, (part) => {
          if (ts.isImportSpecifier(part) || ts.isNamespaceImport(part))
            imported.set(part.name.text, opened(file, node.moduleSpecifier.text));
        });
    return ast.statements
      .filter(ts.isExportDeclaration)
      .flatMap(({ moduleSpecifier, exportClause }) =>
        moduleSpecifier
          ? [opened(file, moduleSpecifier.text)]
          : exportClause.elements.map(({ propertyName, name }) =>
              imported.get((propertyName ?? name).text),
            ),
      )
      .filter(Boolean);
  });

/** `file` and every file whose names it hands on, however many modules they pass through. */
function handedOn(file, asts) {
  const found = new Set([file]);
  for (const next of found)
    if (asts.has(next)) for (const source of exportedAgain(next, asts.get(next))) found.add(source);
  return [...found];
}

/** What a file takes from another package by name, as [package index, name]; `*` is all of it. */
const takenByName = (file, ast) =>
  once("names", file, ast.text, () =>
    ast.statements.flatMap((node) => {
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier)
        return [];
      const index = packages[node.moduleSpecifier.text];
      if (!index) return [];
      const names = ts.isImportDeclaration(node)
        ? node.importClause?.namedBindings
        : node.exportClause;
      if (!names?.elements) return [[index, "*"]];
      return names.elements.map(({ propertyName, name }) => [index, (propertyName ?? name).text]);
    }),
  );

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

const topLevelNames = (ast, exportedOnly = false) => namesIn(ast.statements, exportedOnly);

function namesIn(statements, exportedOnly = false) {
  return statements.flatMap((statement) => {
    if (
      exportedOnly &&
      !statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    )
      return [];
    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.map(({ name }) => name.getText());
    return "name" in statement && statement.name ? [statement.name.text] : [];
  });
}

/** The file of a package's families or entry points that declares and exports `name`. */
function ownerOf(index, name, asts) {
  const source = path.posix.dirname(index);
  for (const [file, ast] of asts)
    if (
      file.startsWith(`${source}/`) &&
      (entryPoints[file] || file.startsWith(`${source}/visitor/families/`)) &&
      once("exports", file, ast.text, () => new Set(topLevelNames(ast, true))).has(name)
    )
      return file;
  return undefined;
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
      return { name: name.getText(), id: id?.initializer?.text, initializer };
    });
}

// Check the exported builder itself. An import or a call in run() cannot guard offers.
function guardedOffers(ast, family) {
  if (!family || !ts.isObjectLiteralExpression(family)) return false;
  const offers = family.properties.find((property) => property.name?.getText() === "offers");
  if (!offers || !ts.isPropertyAssignment(offers) || !ts.isCallExpression(offers.initializer))
    return false;
  const callee = offers.initializer.expression;
  return (
    ts.isIdentifier(callee) &&
    ast.statements.some((node) => {
      if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== "../offers.js")
        return false;
      const bindings = node.importClause?.namedBindings;
      return (
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some(
          ({ name, propertyName }) =>
            (propertyName ?? name).text === "offersFrom" && name.text === callee.text,
        )
      );
    })
  );
}

// Only the local result of the kernel decision carries a checked media fact.
function readsDecidedMedia(node) {
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return false;
  const declaration = node.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== node) return false;
  const statement = declaration.parent.parent;
  if (!ts.isVariableStatement(statement) || !ts.isBlock(statement.parent)) return false;
  return statement.parent.statements.some(
    (sibling) =>
      ts.isVariableStatement(sibling) &&
      (sibling.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
      sibling.declarationList.declarations.some(
        ({ name, initializer }) =>
          ts.isIdentifier(name) &&
          name.text === node.expression.text &&
          initializer &&
          ts.isCallExpression(initializer) &&
          ts.isIdentifier(initializer.expression) &&
          initializer.expression.text === "decideVisitorMedia",
      ),
  );
}

// A replay or a physical split can handle residue. It cannot confer the old
// capabilities on it. Check every read, even in a family that checks another operand.
function checkThingReads(file, ast, problems) {
  const raw = new Set([
    "ash",
    "resource",
    "useCondition",
    "visitorFact",
    "visitorFactRecord",
    "light",
    "media",
    "cover",
    "toolUses",
    "targetUses",
    "visitorUses",
    "clothing",
    "requires",
  ]);
  walk(ast, (node) => {
    const name = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : ts.isBindingElement(node) || ts.isImportSpecifier(node)
          ? (node.propertyName ?? node.name).text
          : undefined;
    if (
      name === "media" &&
      file === `${application}/visitor/families/playing.ts` &&
      readsDecidedMedia(node)
    )
      return;
    if (raw.has(name) || (name === "divisibleAmount" && idOf(file) !== "amounts"))
      problems.push(`${file}: unchecked ${name} read, use the shared living thing checks`);
  });
}

function placeProblems(place, files, asts) {
  const problems = [];
  const directory = `${place.root}/families/`;
  const listFile = listOf(place.root);
  const own = [...files.keys()].filter((file) => file.startsWith(directory)).sort();
  const owners = new Map();
  for (const file of own) {
    if (!/^[a-z][a-z0-9]*\.ts$/u.test(file.slice(directory.length)))
      problems.push(`${file}: expected a family's file, named by its id in lower case`);
    const id = idOf(file);
    const ast = asts.get(file);
    if (place.interface === "VisitorFamilies") checkThingReads(file, ast, problems);
    const families = familyIds(ast, place.suffix);
    for (const family of families) {
      if (place.root === `${application}/visitor` && !guardedOffers(ast, family.initializer))
        problems.push(`${file}: build offers through offersFrom`);
      const owner = owners.get(family.id);
      if (owner) problems.push(`${file}: shares the id ${family.id} with ${owner}`);
      owners.set(family.id, file);
    }
    if (families.length !== 1 || families[0].id !== id || families[0].name !== id + place.suffix)
      problems.push(`${file}: must export exactly ${id}${place.suffix}, whose id is "${id}"`);
    for (const source of sources(file, ast)) {
      // Another package's index hands on every family, so what is taken from it is read by name.
      if (Object.values(packages).includes(source) && !place.root.startsWith(path.dirname(source)))
        continue;
      const barred = handedOn(source, asts).find(
        (handed) => handed.startsWith(directory) || handed === listFile || entryPoints[handed],
      );
      if (barred)
        problems.push(
          `${file}: imports ${source}${barred === source ? "" : `, which exports ${barred} again`}; what families share is passed to them`,
        );
    }
    for (const [index, name] of takenByName(file, ast)) {
      if (place.root.startsWith(path.dirname(index))) continue;
      const owner = name === "*" ? index : ownerOf(index, name, asts);
      if (owner && (entryPoints[owner] || idOf(owner) !== id))
        problems.push(
          `${file}: takes ${name} from ${owner}; what families share is in a module of its own`,
        );
    }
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

/** What the shared-play function holds that is one family's: a step, or a field of the look. */
function sharedPlayProblems(asts) {
  const { file, name, holds, look } = sharedPlay;
  const shared = asts
    .get(file)
    .statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!shared) return [`${file}: must declare ${name}`];
  const answered = shared.body.statements
    .filter((node) => ts.isReturnStatement(node) && ts.isObjectLiteralExpression(node.expression))
    .flatMap(({ expression }) => expression.properties.map((item) => item.name?.getText() ?? "…"));
  const problems = [...new Set([...namesIn(shared.body.statements), ...answered])]
    .filter((held) => !holds.includes(held))
    .map(
      (held) =>
        `${file}: ${name} holds ${held}; it keeps what every shared tool uses, and what one family's tools need goes in ${guest}/families/`,
    );
  walk(shared, (node) => {
    const read =
      ts.isPropertyAccessExpression(node) && node.expression.getText() === "seen"
        ? [node.name.text]
        : ts.isVariableDeclaration(node) &&
            ts.isObjectBindingPattern(node.name) &&
            node.initializer?.getText() === "seen"
          ? node.name.elements.map((item) => (item.propertyName ?? item.name).getText())
          : [];
    for (const field of read)
      if (!look.includes(field))
        problems.push(`${file}: reads ${field} of a look; a family's look field shows it`);
  });
  return problems;
}

/** Every departure from the layout in `files`, a map of repository path to text. */
export function visitorFamilyProblems(committed) {
  const files = withLists(committed);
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
  const lists = places.map(({ root }) => listOf(root));
  for (const [file, ast] of asts) {
    const taken = sources(file, ast).filter((source) => source.includes("/families/"));
    if (taken.length && !lists.includes(file) && !file.includes("/families/"))
      problems.push(`${file}: imports ${taken[0]}; only the list names a family's file`);
  }
  problems.push(...sharedPlayProblems(asts));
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
      if (ts.isIdentifier(node) && all.has(/^([a-z]+)(?:Guest|Look)?Family$/u.exec(node.text)?.[1]))
        problems.push(`${file}: names ${node.text}; it asks the list, never one family`);
    });
  }
  problems.push(...lookProblems(asts));
  return problems;
}

const nameOf = (node) => (ts.isConstructorDeclaration(node) ? "constructor" : node.name?.getText());

/** Every departure from a look built by its families: what the shared files say of one of them. */
function lookProblems(asts) {
  const problems = [];
  const elsewhere = `what a family adds to a look goes in ${looks}/families/`;
  const given = new Map(lookInterfaces.map((name) => [name, new Set()]));
  for (const [file, ast] of asts)
    for (const name of lookInterfaces) {
      const members = declaredMembers(ast, name) ?? [];
      if (file.startsWith(`${looks}/families/`))
        for (const member of members) given.get(name).add(member);
      else if (members.length) problems.push(`${file}: gives ${name} ${members[0]}; ${elsewhere}`);
    }
  const ast = asts.get(owner);
  const registered = asts.get(`${looks}/registered.ts`);
  /** A family's own field or read, wherever `node` writes one. */
  const refuseFields = (file, node) =>
    walk(node, (part) => {
      const name =
        (ts.isPropertyAssignment(part) ||
          ts.isShorthandPropertyAssignment(part) ||
          ts.isPropertySignature(part)) &&
        part.name.getText();
      // `watching` is also a fact of the caller's, which the builder hands on.
      if (name && name !== "watching" && given.get("LookFields").has(name))
        problems.push(`${file}: gives a look's ${name}; ${elsewhere}`);
    });
  refuseFields(`${looks}/registered.ts`, registered);

  const own = new Set(topLevelNames(ast));
  for (const node of ast.statements)
    if (ts.isImportDeclaration(node))
      walk(node, (part) => {
        if ((ts.isImportSpecifier(part) || ts.isNamespaceImport(part)) && part.name)
          own.add(part.name.text);
      });
  if (topLevelNames(ast).includes("VisitorLook"))
    problems.push(`${owner}: declares VisitorLook; ${elsewhere}`);
  const parts = ast.statements.flatMap((statement) =>
    ts.isClassDeclaration(statement) ? [...statement.members] : [statement],
  );
  const found = new Set();
  for (const part of parts) {
    const name = nameOf(part);
    if (given.get("LookReads").has(name))
      problems.push(`${owner}: declares ${name}, a family's own read; ${elsewhere}`);
    const allowed = Object.hasOwn(lookBuilders, name ?? "") ? lookBuilders[name] : undefined;
    if (allowed) {
      found.add(name);
      refuseFields(owner, part);
    }
    const taken = new Set();
    walk(part, (node) => {
      if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword)
        taken.add(`this.${node.name.text}`);
      const { parent } = node;
      if (
        ts.isIdentifier(node) &&
        own.has(node.text) &&
        !(parent.name === node && !ts.isShorthandPropertyAssignment(parent))
      )
        taken.add(node.text);
    });
    for (const use of taken) {
      const refused = allowed
        ? !allowed.includes(use)
        : !visitorReaders.includes(name) && visitorReads.some((read) => use === `this.${read}`);
      if (refused) problems.push(`${owner}: ${name} takes ${use}; ${elsewhere}`);
    }
  }
  for (const name of Object.keys(lookBuilders))
    if (!found.has(name)) problems.push(`${owner}: has no ${name}, which builds a look`);
  return problems;
}

function assertFixturesAreRejected(files) {
  const change = (file, edit) => new Map(files).set(file, edit(files.get(file)));
  const append = (file, code) => change(file, (text) => `${text}\n${code}\n`);
  for (const { root, suffix, interface: name } of places) {
    const speech = `${root}/families/speech.ts`;
    const twin = new Map(files).set(`${root}/families/zither.ts`, files.get(speech));
    const misspelled = new Map(files).set(`${root}/families/speach.ts`, files.get(speech));
    misspelled.delete(speech);
    for (const [why, planted, problem] of [
      [
        "a misspelled file",
        misspelled,
        `${root}/families/speach.ts: must export exactly speach${suffix}`,
      ],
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
  for (const [name, index] of Object.entries(packages)) {
    const source = path.posix.dirname(index);
    const speech = `${source}/visitor/families/speech.ts`;
    for (const code of [
      "thing.resource?.quantity",
      "export const probe = (item) => item.media;",
      "inventory.includes(exit.requires.entityId)",
      "visitorItemById(policy,id)?.toolUses",
      "thing['useCondition']",
      "const { resource: food } = thing",
      "state.elements?.things[id]?.ash",
      "import {visitorFact as fact} from './loads.js'",
    ]) {
      assert(
        visitorFamilyProblems(append(speech, code)).some((found) =>
          found.startsWith(speech + ": unchecked "),
        ),
        `a family must check the thing before ${code}`,
      );
    }
    const refused = `${speech}: imports ${index}, which exports `;
    for (const from of ["../../index.js", name])
      assert(
        visitorFamilyProblems(append(speech, `import { x } from "${from}";`)).some((found) =>
          found.startsWith(refused),
        ),
        `the visitor family check must refuse a family that imports ${from} (${source})`,
      );
  }
  const relay = `${application}/visitor/reading.ts`;
  for (const code of [
    'export { visitorCommandGrant } from "../visitor-command.js";',
    'import { visitorCommandGrant as grant } from "../visitor-command.js";\nexport { grant };',
  ])
    assert(
      visitorFamilyProblems(append(relay, code)).some((found) =>
        found.includes(`imports ${relay}, which exports ${application}/visitor-command.ts again`),
      ),
      "the visitor family check must refuse an entry file that a shared module exports again",
    );
  const playing = `${application}/visitor/families/playing.ts`;
  for (const code of [
    "export const probe = (item) => item.media;",
    "function probe(item) { const played = item; const fact = played.media; }",
  ])
    assert(
      visitorFamilyProblems(append(playing, code)).some((found) =>
        found.startsWith(`${playing}: unchecked media read`),
      ),
      `only a media decision can supply a checked fact in ${code}`,
    );
  for (const [code, problem] of [
    [
      'import { decideCommons } from "@clockgrove/kernel";',
      `decideCommons from ${kernel}/visitor/families/commons.ts`,
    ],
    [
      'import { decideVisitorWait } from "@clockgrove/kernel";',
      `decideVisitorWait from ${kernel}/visitor/families/waiting.ts`,
    ],
    ['import * as all from "@clockgrove/kernel";', `* from ${kernel}/index.ts`],
  ])
    assert(
      visitorFamilyProblems(append(playing, code)).some((found) =>
        found.startsWith(`${playing}: takes ${problem}`),
      ),
      "the visitor family check must refuse another family's rule taken from the kernel",
    );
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
  const intoOwner = (before, code, imports = "") =>
    change(owner, (text) => {
      assert(text.includes(before), `${owner} must hold ${before}`);
      return imports + text.replace(before, () => `${code}\n${before}`);
    });
  const project = "    const fields = await lookFields({";
  for (const [why, planted, file, problem] of [
    [
      "a family's own read among the owner's",
      intoOwner(
        "  private async projectLook(",
        "  async visitorGames(scope, context) { return (await this.visitorRead(scope, context)).state; }",
      ),
      owner,
      "visitorGames takes this.visitorRead",
    ],
    [
      "a listed read that returns to the owner",
      intoOwner("  private async projectLook(", "  async visitorPlot() {}"),
      owner,
      "declares visitorPlot",
    ],
    [
      "a family's rule in the look",
      intoOwner(
        project,
        "    const made = visitorDark(sight.policy, view.spaceId, world);",
        'import { visitorDark } from "@clockgrove/kernel";\n',
      ),
      owner,
      "projectLook takes visitorDark",
    ],
    [
      "a family's field in the look",
      intoOwner(project, "    if (world.commons) return { ...view, made: [] };"),
      owner,
      "gives a look's made",
    ],
    [
      "a family's field in what goes through them",
      change(`${looks}/registered.ts`, (t) =>
        t.replace("const fields: Partial<LookFields> = {};", "const fields = { made: [] };"),
      ),
      `${looks}/registered.ts`,
      "gives a look's made",
    ],
    [
      "a look's shape in the owner",
      append(owner, "type VisitorLook = { readonly made: true };"),
      owner,
      "declares VisitorLook",
    ],
    [
      "a field outside a family's file",
      append(`${looks}/registered.ts`, "interface LookFields { readonly games: true }"),
      `${looks}/registered.ts`,
      "gives LookFields games",
    ],
  ])
    assert(
      visitorFamilyProblems(planted).some(
        (found) => found.startsWith(`${file}: `) && found.includes(problem),
      ),
      `the visitor family check must refuse ${why}`,
    );
}

function assertSharedPlayFixturesAreRejected(files) {
  const { file, name } = sharedPlay;
  const step = "async function sing() {}";
  for (const [why, before, after, problem] of [
    ["one family's step", "  return {\n    retrySecret", `  ${step}\n$&`, "holds sing"],
    [
      "one family's answer",
      "    retrySecret: guest.retrySecret,",
      "$&\n    sing: 1,",
      "holds sing",
    ],
    ["a look field", "    const shown = lookFields", "    list(seen.claims);\n$&", "reads claims"],
    [
      "a look field",
      "    const shown = lookFields",
      "    const { claims } = seen;\n$&",
      "reads claims",
    ],
    [
      "one family by name",
      "guestOpening.open(",
      "bringingGuestFamily.open(",
      "names bringingGuest",
    ],
  ]) {
    const text = files.get(file);
    assert(text.includes(before), `${file}: the planted defect needs ${JSON.stringify(before)}`);
    assert(
      visitorFamilyProblems(new Map(files).set(file, text.replace(before, after))).some(
        (found) => found.startsWith(file) && found.includes(problem),
      ),
      `the visitor family check must refuse ${why} in ${name}`,
    );
  }
}

export async function visitorFamilyFiles(root) {
  const files = new Map();
  for (const source of [kernel, application, guest, looks])
    for (const entry of await readdir(path.join(root, source), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
      const absolute = path.join(entry.parentPath, entry.name);
      const file = path.relative(root, absolute).split(path.sep).join("/");
      files.set(file, await readFile(absolute, "utf8"));
    }
  files.set(owner, await readFile(path.join(root, owner), "utf8"));
  return files;
}

export async function checkVisitorFamilies(root) {
  const files = await visitorFamilyFiles(root);
  try {
    const problems = visitorFamilyProblems(files);
    assert.deepEqual(problems, [], problems.join("\n"));
    // Plant defects in the visitor modules and their public entry points.
    // The live pass above still checks every source for forbidden imports.
    const fixtures = new Map(
      [...files].filter(
        ([file]) =>
          file === owner ||
          Object.hasOwn(entryPoints, file) ||
          Object.values(packages).includes(file) ||
          places.some(({ root }) => file.startsWith(root + "/")),
      ),
    );
    await prove(
      import.meta.url,
      "families",
      [contents(["scripts/visitor-offer-fixture.mjs", "scripts/source-lists.mjs"]), [...fixtures]],
      async () => {
        assert.deepEqual(visitorFamilyProblems(fixtures), []);
        const { assertOfferGuard } = await import("./visitor-offer-fixture.mjs");
        assertOfferGuard(fixtures, visitorFamilyProblems);
        assertFixturesAreRejected(fixtures);
        assertSharedPlayFixturesAreRejected(fixtures);
      },
    );
  } finally {
    kept.clear();
  }
  const counts = places.map(
    ({ root: place }) =>
      `${[...files.keys()].filter((file) => file.startsWith(`${place}/families/`)).length} in ${place}`,
  );
  console.log(`visitor families: ${counts.join(", ")}; none reads another`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await checkVisitorFamilies(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
