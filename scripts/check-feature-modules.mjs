#!/usr/bin/env node

// What a feature adds to a world's state is a file of `sections/`, and what a pack says for one a
// file of `declarations/`, so two features that each add some merge side by side
// (packages/domain/docs/sections.md). The compiler refuses a file whose section lacks a field, an
// event or a reducer it adds. This holds the layout: each file exports what is listed by its name,
// and the shared files the features came from name no feature's field or event.

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { prove } from "./rule-proofs.mjs";

const world = "packages/domain/src/world.ts";
const policy = "packages/world-pack-sdk/src/visitor-policy.ts";
const lengths = "packages/kernel/src/visitor/lengths.ts";
const map = "packages/kernel/src/visitor/map.ts";

/**
 * Each directory of modules. `registry` is the interface each file adds its id to, `suffix` ends
 * the constant it exports, and `interfaces` are those of `shared` it adds fields to, each with the
 * member that names them in the registry and every field the shared file may give it.
 */
const places = [
  {
    directory: "packages/domain/src/sections",
    registry: "WorldSections",
    suffix: "Section",
    shared: world,
    interfaces: {
      WorldState: [
        "state",
        "schemaVersion tenantId worldId timelineId partitionId revision simulationTime weather spatialFrames spatialRegions anchorGraphs entities".split(
          " ",
        ),
      ],
      WorldEntity: [
        "thing",
        "authoredComponentIds objectId spaceId archetypeId pose blockingRadius containment resource lifecycle needs personality physics shelter weatherProtection locationId selectedAction movement settledDwells portal conversationMode scriptedConversationLines".split(
          " ",
        ),
      ],
      WorldBehaviorPolicy: [
        "policy",
        "schemaVersion version decisionIntervalMs hungerPerInterval wetnessPerInterval dryingPerInterval hungerWeight shelterWeight".split(
          " ",
        ),
      ],
    },
  },
  {
    directory: "packages/world-pack-sdk/src/declarations",
    registry: "VisitorDeclarations",
    suffix: "Declaration",
    shared: policy,
    interfaces: {
      VisitorPolicy: ["policy", ["type", "schemaVersion", "entrySpaceId", "spaces", "entities"]],
      VisitorSpace: ["space", ["exits", "denyEntry"]],
      VisitorExit: ["exit", ["name", "to", "reverse", "way"]],
      VisitorEntity: ["entity", []],
    },
  },
  {
    // Types only: the SDK's file of the same feature reads what a pack says.
    directory: "packages/kernel/src/visitor/declarations",
    shared: map,
    interfaces: {
      VisitorMap: [undefined, ["entrySpaceId", "spaces", "entities", "brought", "heaps"]],
      VisitorSpace: [undefined, ["exits", "denyEntry"]],
      VisitorExit: [undefined, ["name", "to", "reverse", "way"]],
      VisitorEntity: [undefined, []],
    },
  },
];

/** The shared files that may name no section's event, its field of a thing, or a list of its state. */
const events = [world, "packages/domain/src/events/world-events.ts"];
const things = "packages/domain/src/changesets/entity.ts";
const commands = [
  "packages/application/src/visitor/family.ts",
  "packages/application/src/world-command/visit.ts",
];

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
const nameOf = (node) => (node.name && "text" in node.name ? node.name.text : undefined);

/** The members `ast` gives interface `name`, each name with its node. */
function membersOf(ast, name) {
  const members = [];
  walk(ast, (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name)
      for (const member of node.members) members.push([nameOf(member), member]);
  });
  return members;
}

/** The names a registry's member gives as a union of strings. */
function named(member, key) {
  const found = [];
  const part = member?.type?.members?.find((item) => nameOf(item) === key);
  if (part)
    walk(part, (node) => {
      if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal))
        found.push(node.literal.text);
    });
  return found;
}

/** The constant `name` a file exports, as its object literal. */
function exported(ast, name) {
  for (const node of ast.statements)
    if (
      ts.isVariableStatement(node) &&
      node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    )
      for (const { name: found, initializer } of node.declarationList.declarations)
        if (found.getText() === name && initializer && ts.isObjectLiteralExpression(initializer))
          return initializer;
  return undefined;
}
const property = (object, key) => object?.properties.find((item) => nameOf(item) === key);

/** Every departure from the layout in `files`, a map of repository path to text. */
export function featureModuleProblems(files) {
  const problems = [];
  const asts = new Map([...files].map(([file, text]) => [file, parseSource(file, text)]));
  const sectionEvents = new Set();
  const thingFields = new Set();
  for (const { directory, registry, suffix, shared, interfaces } of places) {
    const own = [...asts].filter(([file]) => file.startsWith(`${directory}/`));
    const owners = new Map();
    for (const [file, ast] of own) {
      const id = path.basename(file, ".ts");
      if (!/^[a-z][a-zA-Z0-9]*$/u.test(id) || file !== `${directory}/${id}.ts`)
        problems.push(`${file}: must be named by its id, in letters and digits`);
      const members = registry ? membersOf(ast, registry) : [];
      if (registry) {
        if (members.length !== 1 || members[0][0] !== id)
          problems.push(`${file}: must give ${registry} exactly ${id}`);
        const constant = exported(ast, id + suffix);
        if (property(constant, "id")?.initializer?.text !== id)
          problems.push(`${file}: must export ${id}${suffix}, whose id is "${id}"`);
        for (const event of property(constant, "events")?.initializer?.properties ?? [])
          if (nameOf(event)) sectionEvents.add(nameOf(event));
      }
      let added = 0;
      for (const [name, [key]] of Object.entries(interfaces)) {
        const declared = named(members[0]?.[1], key);
        for (const [field] of membersOf(ast, name)) {
          added += 1;
          if (registry && !declared.includes(field))
            problems.push(`${file}: adds ${field} to ${name}, which ${registry} does not name`);
          const other = owners.get(`${name}.${field}`);
          if (other) problems.push(`${file}: adds ${field} to ${name}, as ${other} does`);
          owners.set(`${name}.${field}`, file);
          if (name === "WorldEntity") thingFields.add(field);
        }
      }
      if (!registry && !added) problems.push(`${file}: adds nothing to ${path.basename(shared)}`);
    }
    for (const [name, [, core]] of Object.entries(interfaces))
      for (const [field] of membersOf(asts.get(shared), name))
        if (!core.includes(field))
          problems.push(
            `${shared}: gives ${name} ${field}; a feature's field goes in a file of ${directory}/`,
          );
  }
  // Act kinds include computed game choices. Keep all act-shaped literals out of the collector.
  walk(asts.get(lengths), (node) => {
    const kind = ts.isStringLiteralLike(node)
      ? node.text
      : ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)
        ? node.name.text
        : undefined;
    if (kind === "actLengths" && ts.isLiteralTypeNode(node.parent)) return;
    if (kind && /^[a-z][a-zA-Z0-9-]*$/u.test(kind))
      problems.push(`${lengths}: names ${kind}; act lengths belong to their family`);
  });
  for (const file of events)
    walk(asts.get(file), (node) => {
      if (ts.isStringLiteralLike(node) && sectionEvents.has(node.text))
        problems.push(`${file}: names ${node.text}, the event of a section's own file`);
    });
  walk(asts.get(things), (node) => {
    const field =
      ts.isPropertyAccessExpression(node) || ts.isPropertyAssignment(node) ? node.name.text : "";
    if (thingFields.has(field))
      problems.push(`${things}: names ${field}; whether a thing keeps it is said in its section`);
  });
  for (const file of commands)
    walk(asts.get(file), (node) => {
      if (
        ts.isTypeReferenceNode(node) &&
        node.typeName.getText() === "Pick" &&
        node.typeArguments?.[0]?.getText() === "WorldState"
      )
        problems.push(
          `${file}: lists fields of WorldState; a section's \`command\` names what a command reads`,
        );
    });
  return problems;
}

function assertFixturesAreRejected(files) {
  const [sections, declarations, types] = places.map(({ directory }) => directory);
  const append = (file, text) => [file, `${files.get(file)}\n${text}\n`];
  const swap = (file, before, after) => {
    assert(files.get(file).includes(before), `${file}: the planted defect needs ${before}`);
    return [file, files.get(file).replace(before, after)];
  };
  for (const [[file, text], problem] of [
    [[`${sections}/tallies.ts`, "export {};"], "must export talliesSection"],
    [[`${declarations}/tallies.ts`, "export {};"], "must give VisitorDeclarations exactly tallies"],
    [[`${types}/tallies.ts`, "export {};"], "adds nothing to map.ts"],
    [swap(`${sections}/commons.ts`, 'id: "commons"', 'id: "claims"'), "must export commonsSection"],
    [append(`${sections}/games.ts`, "interface WorldState { tallies: 1 }"), "adds tallies to"],
    [append(`${sections}/games.ts`, "interface WorldState { commons: 1 }"), "adds commons to"],
    [append(world, "interface WorldState { tallies: 1 }"), "gives WorldState tallies"],
    [append(policy, "interface VisitorPolicy { tallies: 1 }"), "gives VisitorPolicy tallies"],
    [append(map, "interface VisitorMap { tallies: 1 }"), "gives VisitorMap tallies"],
    [append(world, 'const one = "amount.made";'), "names amount.made"],
    [append(lengths, 'const fixed = new Set(["say"]);'), "names say"],
    [append(lengths, "const defaults = { move: 0 };"), "names move"],
    [append(things, "const one = previous.made;"), "names made"],
    ...commands.map((name) => [
      append(name, 'type One = Pick<WorldState, "tallies">;'),
      "lists fields of WorldState",
    ]),
  ])
    assert(
      featureModuleProblems(new Map(files).set(file, text)).some((found) =>
        found.startsWith(`${file}: ${problem}`),
      ),
      `the feature module check must refuse ${file}: ${problem}`,
    );
}

export async function checkFeatureModules(root) {
  const names = [...events, things, ...commands, policy, map, lengths];
  // A tool's own hidden folder holds no module; TypeScript leaves such folders out too.
  for (const { directory } of places)
    for (const entry of await readdir(path.join(root, directory), { withFileTypes: true }))
      if (!(entry.isDirectory() && entry.name.startsWith(".")))
        names.push(`${directory}/${entry.name}`);
  const files = new Map(
    await Promise.all(
      names.map(async (name) => [name, await readFile(path.join(root, name), "utf8")]),
    ),
  );
  const problems = featureModuleProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  await prove(import.meta.url, "controls", [...files], () => assertFixturesAreRejected(files));
  const counts = places.map(
    ({ directory }) =>
      `${names.filter((name) => name.startsWith(`${directory}/`)).length} in ${directory}`,
  );
  console.log(`feature modules: ${counts.join(", ")}; the shared files name none`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await checkFeatureModules(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
