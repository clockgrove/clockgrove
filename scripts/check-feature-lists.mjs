#!/usr/bin/env node
// Two features that each add acts, events and exports merge side by side only while no committed list
// names every feature's (issue 2301). This holds the places that were such lists: the lists of
// families and of package exports are made (scripts/source-lists.mjs) and never written by hand, and
// each event type the database treats apart has a schema file of its own that says what the code says.
// An event type that is left out or misspelled is named here, before any database starts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { EXPORT_ROOTS, FAMILY_ROOTS, moduleExports } from "./source-lists.mjs";

const JOURNAL = "03_journal_event_";
const COGNITION = "08_cognition_event_";
const JOURNAL_ROWS =
  /^INSERT INTO clockgrove\.event_type_uses \(event_type, use\) VALUES ((?:\('[^']+', '[^']+'\)(?:, )?)+);\n$/u;
const COGNITION_ROW =
  /^INSERT INTO clockgrove\.cognitive_event_types \(event_type, schema_version, subject\) VALUES \('([^']+)', (\d+), '([^']+)'\);\n$/u;

/** What is wrong with an entry point that must hold only made lists, and with a hand-written list. */
export function entryPointProblems(files) {
  const problems = [];
  for (const root of EXPORT_ROOTS)
    for (const line of files.get(`${root}/index.ts`).split("\n"))
      if (line && !line.startsWith("//") && !/^export \* from "\.\/[\w/]+\.list\.js";$/u.test(line))
        problems.push(
          `${root}/index.ts: holds ${line}; a module says itself what the package exports, with // package-export`,
        );
  for (const root of FAMILY_ROOTS)
    if (files.has(`${root}/families.ts`))
      problems.push(`${root}/families.ts: a family is listed by its file in ${root}/families/`);
  return problems;
}

/**
 * Every difference between the schema's event types and the code's. `schema` maps the names of
 * db/schema to their text; `code` holds the types whose content rule replay and perception replay
 * give, every type a journal holds, and each cognitive type's `[version, subject]`.
 */
export function eventTypeProblems(schema, { replayed, perceived, journaled, cognitive }) {
  const problems = [];
  const uses = new Map();
  const recorded = new Map();
  for (const [name, text] of schema) {
    const file = `db/schema/${name}`;
    const prefix = [JOURNAL, COGNITION].find((start) => name.startsWith(start));
    if (!prefix) {
      if (/INSERT INTO clockgrove\.(?:event_type_uses|cognitive_event_types)\b/u.test(text))
        problems.push(`${file}: enters event types; each type has a schema file of its own`);
      continue;
    }
    const type = name.slice(prefix.length, -".sql".length);
    let named;
    if (prefix === JOURNAL) {
      const rows = [...(JOURNAL_ROWS.exec(text)?.[1] ?? "").matchAll(/\('([^']+)', '([^']+)'\)/gu)];
      named = rows.map(([, each]) => each);
      uses.set(type, new Set(rows.map(([, , use]) => use)));
    } else {
      const [, each, version, subject] = COGNITION_ROW.exec(text) ?? [];
      named = each ? [each] : [];
      recorded.set(type, [Number(version), subject]);
    }
    if (named.length === 0) problems.push(`${file}: is not one INSERT of the rows of ${type}`);
    for (const each of named)
      if (each !== type) problems.push(`${file}: holds a row of ${each}, not of ${type}`);
  }
  for (const [use, types] of [
    ["replayed", replayed],
    ["perceived", perceived],
  ]) {
    for (const type of types)
      if (!uses.get(type)?.has(use))
        problems.push(`db/schema/${JOURNAL}${type}.sql: does not say that ${type} is ${use}`);
    for (const [type, said] of uses)
      if (said.has(use) && !types.includes(type))
        problems.push(
          `db/schema/${JOURNAL}${type}.sql: says that ${type} is ${use}, and no such type in the code is`,
        );
  }
  for (const [type, said] of uses)
    if (said.has("recalled") && !journaled.includes(type))
      problems.push(
        `db/schema/${JOURNAL}${type}.sql: says that ${type} is recalled, and the code records no such type`,
      );
  for (const [type, expected] of Object.entries(cognitive))
    if (String(recorded.get(type)) !== String(expected))
      problems.push(
        `db/schema/${COGNITION}${type}.sql: must enter ${type} at version ${expected[0]} with subject ${expected[1]}`,
      );
  for (const type of recorded.keys())
    if (!Object.hasOwn(cognitive, type))
      problems.push(`db/schema/${COGNITION}${type}.sql: the code records no cognitive ${type}`);
  return problems;
}

/** The code's own account of its event types, from the sources. */
async function codeEventTypes() {
  await import("../packages/simulator/cli/typescript-hooks.mjs");
  const application = await import("../packages/application/src/index.ts");
  const contracts = await import("../packages/contracts/src/index.ts");
  return {
    replayed: [
      ...application.WORLD_KERNEL_EVENT_TYPES,
      ...new Set([...application.VISITOR_REPLAYED_TYPES, ...application.VISITOR_FACT_TYPES]),
      // rule_replay_positions gives one kind of what is sensed, by a rule of its own, and nothing of
      // what is held unseen.
    ].filter((type) => type !== application.VISITOR_SENSE && type !== application.VISITOR_HOLDING),
    perceived: application.VISITOR_PERCEIVED_TYPES,
    journaled: application.JOURNAL_EVENT_TYPES,
    cognitive: Object.fromEntries(
      Object.entries(contracts.COGNITIVE_EVENT_SUBJECTS).map(([type, subject]) => [
        type,
        [contracts.cognitiveEventSchemaVersion(type), subject],
      ]),
    ),
  };
}

function assertDefectsAreNamed(files, schema, code) {
  const refuses = (problems, expected) =>
    assert(
      problems.some((found) => found.includes(expected)),
      `the feature list check must say ${JSON.stringify(expected)}, not ${JSON.stringify(problems)}`,
    );
  const kernel = "packages/kernel/src/index.ts";
  refuses(
    entryPointProblems(new Map(files).set(kernel, 'export * from "./brought.js";\n')),
    `${kernel}: holds export * from "./brought.js"`,
  );
  refuses(
    entryPointProblems(new Map(files).set("packages/kernel/src/visitor/families.ts", "")),
    "packages/kernel/src/visitor/families.ts: a family is listed by its file",
  );
  for (const [text, message] of [
    ["// package-exports\nexport const a = 1;", "a.ts:1: cannot read"],
    ["\n// package-export\nconst a = 1;", "a.ts:2: no exported declaration follows"],
    ["// package-export: *\n// package-export\nexport const a = 1;", "a.ts: exports everything"],
  ])
    assert.throws(() => moduleExports("a.ts", text), { message: new RegExp(`^${message}`, "u") });
  assert.equal(
    moduleExports(
      "b/a.ts",
      "// package-export\nexport interface A {}\n// package-export as C\nexport const b = 1;",
    ),
    'export { type A, b as C } from "./b/a.js";\n',
  );

  const sound = `${JOURNAL}visitor.sound.sql`;
  const belief = `${COGNITION}BeliefRevised.sql`;
  const planted = (name, edit) => {
    const changed = new Map(schema);
    const text = edit?.(schema.get(name));
    assert.notEqual(text, schema.get(name), `${name}: the planted defect changes nothing`);
    if (text === undefined) changed.delete(name);
    else changed.set(name, text);
    return eventTypeProblems(changed, code);
  };
  refuses(planted(sound), `${sound}: does not say that visitor.sound is perceived`);
  refuses(
    planted(sound, (text) => text.replace("'visitor.sound'", "'visitor.sonud'")),
    `${sound}: holds a row of visitor.sonud, not of visitor.sound`,
  );
  refuses(
    planted(sound, (text) => text.replace("'perceived'", "'replayed'")),
    "says that visitor.sound is replayed",
  );
  refuses(planted(belief), `${belief}: must enter BeliefRevised at version 2`);
  refuses(
    planted("03_journal.sql", (text) => text + schema.get(sound)),
    "03_journal.sql: enters event types",
  );
  const misspelled = new Map(schema).set(
    `${JOURNAL}trade.setled.sql`,
    "INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('trade.setled', 'replayed');\n",
  );
  refuses(eventTypeProblems(misspelled, code), "says that trade.setled is replayed");
}

export async function checkFeatureLists(root) {
  const files = new Map();
  for (const file of [
    ...EXPORT_ROOTS.map((directory) => `${directory}/index.ts`),
    ...FAMILY_ROOTS.map((directory) => `${directory}/families.ts`),
  ])
    if (existsSync(path.join(root, file)))
      files.set(file, await readFile(path.join(root, file), "utf8"));
  const directory = path.join(root, "db/schema");
  const schema = new Map();
  for (const name of (await readdir(directory)).sort())
    schema.set(name, await readFile(path.join(directory, name), "utf8"));
  const code = await codeEventTypes();
  const { guestTools } = await import("../apps/runtime/src/guest-tools/index.ts");
  const expected = guestTools
    .flatMap(({ names }) => names)
    .filter((name) => name.startsWith("play_"))
    .map((name) => `${name}.md`)
    .sort();
  const pages = await readdir(path.join(root, "docs/protocols/mcp/play"));
  assert.deepEqual(
    pages.filter((page) => page.endsWith(".md")).sort(),
    expected,
    "Each registered play tool needs exactly its own page in docs/protocols/mcp/play",
  );
  const problems = [...entryPointProblems(files), ...eventTypeProblems(schema, code)];
  assert.deepEqual(problems, [], problems.join("\n"));
  assertDefectsAreNamed(files, schema, code);
  console.log(
    `feature lists: ${code.replayed.length} replayed, ${code.perceived.length} perceived and ${Object.keys(code.cognitive).length} cognitive event types, each in a schema file of its own`,
  );
}

if (import.meta.main) await checkFeatureLists(path.resolve(import.meta.dirname, ".."));
