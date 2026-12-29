// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 17
// test-claim: db:verify refuses an upgrade that fails on an empty database, or on one also deployed
//   between two merges
import { expect, it } from "vitest";
import { branch, main, merge, useRepository, verify } from "./fixtures/upgrade-branches.mjs";

useRepository();

const file = "25_media_desk_tickets.sql";
const same = (text) => text;
const adding = (sql) => (text) => `${text}${sql}`;
const probe = "CREATE INDEX tenants_probe ON clockgrove.tenants (display_name);\n";
const probeIf = (condition) => `DO $$ BEGIN IF ${condition} THEN ${probe.trim()} END IF; END $$;\n`;
const rename = (from, to) =>
  `UPDATE clockgrove.tenants SET display_name = '${to}' WHERE display_name = '${from}';\n`;
const refused = async (base, change) => {
  const { passed, output } = await verify(base, await merge(base, change));
  expect(passed, output).toBe(false);
  return output;
};

it.concurrent("refuses an upgrade that skips a schema change on an empty database", async () => {
  const sql = probeIf("EXISTS (SELECT FROM clockgrove.tenants)");
  const output = await refused(main, await branch(main, 0, "probe", file, adding(probe), sql));
  expect(output).toContain("upgraded schema differs from fresh installation (empty)");
});

it.concurrent("refuses a schema change that an upgrade deployed in between makes it skip", async () => {
  const withA = await merge(
    main,
    await branch(
      main,
      1,
      "lower",
      file,
      same,
      "UPDATE clockgrove.tenants SET display_name = lower(display_name);\n",
    ),
  );
  // Named before A. It makes the index on an empty database, and on one that A has not changed.
  const sql = probeIf(
    "NOT EXISTS (SELECT FROM clockgrove.tenants) OR EXISTS (SELECT FROM clockgrove.tenants WHERE display_name <> lower(display_name))",
  );
  const output = await refused(withA, await branch(main, 0, "probe", file, adding(probe), sql));
  expect(output).toContain(
    `upgraded schema differs from fresh installation (with rows, then from ${withA.slice(0, 8)})`,
  );
});

it.concurrent("refuses an upgrade that breaks a database deployed between two others", async () => {
  const check =
    "ALTER TABLE clockgrove.tenants ADD CONSTRAINT tenants_not_other CHECK (display_name <> 'Other');\n";
  const withA = await merge(
    main,
    await branch(main, 1, "a", file, same, rename("Representative tenant", "New")),
  );
  const withB = await merge(
    withA,
    await branch(withA, 2, "b", file, adding(check), rename("New", "Current") + check),
  );
  // Named before both: only the rows A alone produced, which no fixture holds, meet it.
  const c = await branch(main, 0, "c", file, same, rename("New", "Other"));
  const output = await refused(withB, c);
  expect(output).toContain(
    `deployed from ${main.slice(0, 8)} failed (with rows, then from ${withA.slice(0, 8)})`,
  );
  expect(output).toContain("tenants_not_other");
});
