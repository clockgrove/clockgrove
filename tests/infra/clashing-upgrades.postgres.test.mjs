// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9
// test-claim: db:verify refuses an upgrade that drops an earlier one's change, both on main as it
//   stands and on a database deployed before either
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { repositoryRoot } from "../../scripts/database/lib.mjs";
import { branch, main, merge, useRepository, verify } from "./fixtures/upgrade-branches.mjs";

useRepository();

it("refuses an upgrade that drops an earlier one's change, in either order they can run", async () => {
  const file = "25_media_desk_tickets.sql";
  const start = "AS $$\n  WITH held AS (\n";
  const end = "  WHERE clockgrove.has_runtime_context(t)\n$$;\n";
  const early = (text) => text.replace(start, () => `${start}    -- from A\n`);
  const late = (text) => text.replace(end, () => `    -- from B\n${end}`);
  const original = await readFile(path.join(repositoryRoot, "db/schema", file), "utf8");
  const replacing = (change) => {
    const text = change(original);
    expect(text).not.toBe(original);
    const body = text.slice(text.indexOf("CREATE FUNCTION clockgrove.media_desk_room"));
    return body
      .slice(0, body.indexOf("\n$$;\n") + 5)
      .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
  };
  const both = (text) => late(early(text));
  const a = await branch(main, 1, "room-a", file, early, replacing(early));
  const withA = await merge(main, a);
  const refused = /upgraded schema differs from fresh installation/u;
  const [dropped, rewritten] = await Promise.all([
    // B was written without A: Git merges db/schema cleanly, but B's upgrade drops A's line.
    branch(main, 2, "room-b", file, late, replacing(late)).then(async (b) =>
      verify(withA, await merge(withA, b)),
    ),
    // B now holds both lines but still runs before A, which drops B's line from an older database.
    branch(withA, 0, "room-b", file, late, replacing(both)).then((b) => verify(withA, b)),
  ]);
  expect(dropped.passed).toBe(false);
  expect(dropped.output).toMatch(refused);
  expect(dropped.output).toContain(`deployed from ${withA.slice(0, 8)}: upgraded`);
  expect(rewritten.passed).toBe(false);
  expect(rewritten.output).toMatch(refused);
  expect(rewritten.output).toContain(`deployed from ${main.slice(0, 8)}: upgraded`);
});
