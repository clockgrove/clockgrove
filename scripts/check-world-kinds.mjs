// One world, however it is entered (issue 2165): every place in db/schema and in the packages' and
// apps' source that tells one kind of world from another is listed under scripts/world-kinds with its reason, and a place
// missing from the list, or listed and gone, fails. There are two such differences. A `branch`
// timeline is a what-if copy of a world. A private world is a world with a `live` timeline, exactly as
// a town is, and a `kept_worlds` row that says who may enter and when it was last played. So a test for `live`
// treats a private world as a town. No listed place decides an act or stores one another way: the
// packages that decide may hold no such test, and nothing that reads a private world's row or a
// watcher's standing may write an act. `pnpm check` runs this through scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { sourceFiles } from "./check-browser-tests.mjs";

// The private-game engine in packages/simulator keeps its games outside a world and is being retired.
const SOURCE = /^(?:apps|packages)\/(?!simulator\/)[^/]+\/src\/.+\.ts$/u;
/** Where an act is decided: the same rules for every world, so no test of its kind. */
const DECIDES = /^packages\/(?:contracts|domain|kernel|world-pack-sdk)\//u;
const PRIVATE =
  /\b(?:kept_worlds|invited_players|world_invitations|world_unattended|governing_scope|governing_world|town_world_id|townWorldId|world-watcher|isWorldWatcher|refuseWatcher|world-overseer|isWorldOnlooker|refuseOnlooker|watchedFrom|guest_watched_from|oversee|unattended|mayRest|mayHaveRested|liveThrough|privateWorlds|guestWorld|tokenScope|townGuest)\b|\.watching\b|\bidentity\.town\b/u;
const BRANCH_SQL = /'(?:live|branch)'/u;
const BRANCH_TS =
  /\bkind\s*(?:=|<>|IS (?:NOT )?DISTINCT FROM)\s*'(?:live|branch)'|["'`]branch:|\b(?:kind|timelineKind)\)? [!=]== "(?:live|branch)"|\?\.kind [!=]== "(?:live|branch)"|"live" \| "branch"/u;
// A world's birth sets out its empty places, and its expiry deletes everything it had; neither is an act.
const STORES_ACT =
  /(?:INSERT INTO|UPDATE) clockgrove\.(?:authority_decisions|command_receipts|events|event_dispatches|partition_states)\b/u;
const OBJECT =
  /^\s*(?:CREATE|ALTER) (?:OR REPLACE |UNIQUE |CONSTRAINT )*(?:FUNCTION|INDEX|POLICY|TABLE(?: ONLY)?|TRIGGER|VIEW) (?:clockgrove\w*\.)?(\w+)/u;

/** Mirror the source path, with one more component for an SQL object. A place can have several reasons. */
async function worldKindReasons(root) {
  const directory = path.join(root, "scripts/world-kinds");
  const reasons = new Map();
  for (const file of (await readdir(directory, { recursive: true })).sort()) {
    if (!file.endsWith(".json")) continue;
    const place = file.slice(0, -5).split(path.sep).join("/").replace(".sql/", ".sql:");
    const entries = JSON.parse(await readFile(path.join(directory, file), "utf8"));
    assert.ok(Array.isArray(entries) && entries.length, `${place}: missing reasons`);
    for (const reason of entries) {
      assert.ok(typeof reason === "string" && reason.trim(), `${place}: missing reason`);
      if (!reasons.has(reason)) reasons.set(reason, []);
      reasons.get(reason).push(place);
    }
  }
  return [...reasons];
}

/** Every place that tests a world's kind, and what is wrong with it or with the list. */
export function worldKindProblems(files, reasons) {
  const problems = [];
  const found = new Set();
  const listed = reasons.flatMap(([, places]) => places);
  for (const [file, source] of files) {
    const sql = file.endsWith(".sql");
    const lines = new Map();
    let place = file;
    for (const line of source.split("\n")) {
      if (/^\s*(?:--|\/\/|\/?\*)/u.test(line)) continue;
      const object = sql && OBJECT.exec(line);
      if (object) place = `${file}:${object[1]}`;
      lines.set(place, `${lines.get(place) ?? ""}${line.replace(/\bRETURN 'live'/gu, "")}\n`);
    }
    for (const [name, text] of lines) {
      const isPrivate = PRIVATE.test(text);
      if (!isPrivate && !(sql ? BRANCH_SQL : BRANCH_TS).test(text)) continue;
      found.add(name);
      if (DECIDES.test(name))
        problems.push(`${name}: decides acts, so it may not test a world's kind`);
      else if (!listed.includes(name))
        problems.push(`${name}: tests a world's kind; list it with its reason`);
      if (isPrivate && STORES_ACT.test(text))
        problems.push(`${name}: stores an act and tells a private world from a town`);
    }
  }
  for (const name of new Set(listed))
    if (!found.has(name)) problems.push(`${name}: listed, but tests no world's kind`);
  for (const [reason, places] of reasons)
    if (new Set(places).size !== places.length) problems.push(`${reason}: lists a place twice`);
  return problems;
}

export async function checkWorldKinds(root) {
  // Negative control: an unlisted test, a test where acts are decided, a private world's own way to
  // store an act and a stale entry are refused; a listed test and a comment are not.
  assert.deepEqual(
    worldKindProblems(
      [
        ["db/schema/a.sql", "CREATE FUNCTION clockgrove.one() AS $$\n  WHERE kind = 'live'"],
        ["db/schema/b.sql", "CREATE FUNCTION clockgrove.two() AS $$\n -- 'live'\n  kept_worlds"],
        [
          "db/schema/c.sql",
          "CREATE FUNCTION clockgrove.three()\n  kept_worlds; INSERT INTO clockgrove.events",
        ],
        ["packages/kernel/src/d.ts", 'if (timelineId.startsWith("branch:"))'],
        ["apps/runtime/src/e.ts", "if (same(identity.town, identity.scope)) admit();"],
      ],
      [["why", ["db/schema/a.sql:one", "db/schema/c.sql:three", "gone.ts"]]],
    ),
    [
      "db/schema/b.sql:two: tests a world's kind; list it with its reason",
      "db/schema/c.sql:three: stores an act and tells a private world from a town",
      "packages/kernel/src/d.ts: decides acts, so it may not test a world's kind",
      "apps/runtime/src/e.ts: tests a world's kind; list it with its reason",
      "gone.ts: listed, but tests no world's kind",
    ],
    "world kinds negative control",
  );
  const schema = path.join(root, "db/schema");
  const names = (await readdir(schema)).filter((name) => name.endsWith(".sql")).sort();
  const files = [
    ...(await Promise.all(
      names.map(async (name) => [
        `db/schema/${name}`,
        await readFile(path.join(schema, name), "utf8"),
      ]),
    )),
    ...(await sourceFiles(root, (file) => SOURCE.test(file))),
  ];
  const reasons = await worldKindReasons(root);
  const problems = worldKindProblems(files, reasons);
  assert.deepEqual(problems, [], problems.join("\n"));
  const places = new Set(reasons.flatMap(([, listed]) => listed)).size;
  console.log(
    `world kinds: ${places} places tell one kind of world from another, each with a reason`,
  );
}
