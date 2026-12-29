// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: db:verify refuses two upgrades that clash only when one deploy runs both, or only in
//   the rows a database keeps
import { expect, it } from "vitest";
import { branch, main, merge, useRepository, verify } from "./fixtures/upgrade-branches.mjs";

useRepository();

const cursors = "CREATE INDEX cursors_probe ON clockgrove.member_feed_cursors (tenant_id);\n";
const tickets = "CREATE INDEX tickets_probe ON clockgrove.media_desk_tickets (tenant_id);\n";
const rename = (from, to) =>
  `UPDATE clockgrove.tenants SET display_name = '${to}' WHERE display_name = '${from}';\n`;

/** Verifies B, named at `minutes`, on a main that already merged A, named at minute one. */
async function clash(slug, minutes, sqlA, sqlB, constraint = "") {
  const adding = (sql) => (text) => `${text}${sql}`;
  const [a, b] = await Promise.all([
    branch(main, 1, `${slug}-a`, "19_feed_cursors.sql", adding(cursors), cursors + sqlA),
    branch(
      main,
      minutes,
      `${slug}-b`,
      "25_media_desk_tickets.sql",
      adding(tickets + constraint),
      tickets + sqlB + constraint,
    ),
  ]);
  const withA = await merge(main, a);
  const { passed, output } = await verify(withA, await merge(withA, b));
  expect(passed, output).toBe(false);
  // Only a database from before both meets the clash.
  expect(output).not.toMatch(
    new RegExp(`from ${withA.slice(0, 8)}(?: failed|: upgraded schema)`, "u"),
  );
  expect(output).toContain(`upgrading a database deployed from ${main.slice(0, 8)}`);
  return output;
}

it("refuses upgrades that clash in one deploy or in the rows a database keeps", async () => {
  const affected =
    "CREATE TEMPORARY TABLE affected_tenants ON COMMIT DROP AS SELECT tenant_id FROM clockgrove.tenants;\n";
  const [together, refusedRow, otherRow] = await Promise.all([
    // In name order, each alone: only one transaction that runs both creates the table twice.
    clash("scratch", 2, affected, affected),
    // B merged last but runs first, so A brings back the name B forbids. Without rows both pass.
    clash(
      "forbidden",
      0,
      rename("Representative tenant", "New"),
      rename("New", "Current"),
      "ALTER TABLE clockgrove.tenants ADD CONSTRAINT tenants_not_new CHECK (display_name <> 'New');\n",
    ),
    // The same with nothing to refuse the row: the name depends on when the database was deployed.
    clash("renamed", 0, rename("Representative tenant", "New"), rename("New", "Current")),
  ]);
  expect(together).toContain('relation "affected_tenants" already exists');
  expect(refusedRow).toContain("tenants_not_new");
  expect(otherRow).toContain("its rows depend on whether it was also deployed from");
});
