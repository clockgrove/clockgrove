// test-tier: 0
// test-seconds: 10
// test-claim: Every table that holds something of a world is listed in docs/protocols/undo.md, those that go back are the ones the
//  database restores, and no rule on them stands in an undo's way. An erasure takes the copies undo keeps with it.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { type DatabaseFixture, truthOf } from "./world-fixture.js";

it("names what an undo does with every store of a world", async () => {
  const doc = await readFile(
    path.resolve(import.meta.dirname, "../../../docs/protocols/undo.md"),
    "utf8",
  );
  const [, lists = ""] = doc.split("## Every store of a world");
  const [, back = "", kept = ""] = lists.split(/\*\*Goes back\.\*\*|\*\*Follows by/u);
  const named = (text: string) =>
    [...text.matchAll(/`([a-z]+(?:_[a-z]+)*)`/gu)].map(([, name]) => name!);
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const names = async (query: string) =>
      (
        await truthOf(fixture)(`SELECT string_agg(name, ' ' ORDER BY name) FROM (${query}) q`)
      ).split(" ");
    const restored = await names("SELECT store AS name FROM clockgrove.undo_stores()");
    const notes = ["undo_images", "taken_back_rows"];
    expect(
      named(back)
        .filter((name) => !notes.includes(name))
        .sort(),
    ).toEqual(restored);
    const held =
      await names(`SELECT DISTINCT table_name::text AS name FROM information_schema.columns
      JOIN information_schema.tables USING (table_schema, table_name)
      WHERE table_schema IN ('clockgrove', 'clockgrove_birth') AND table_type = 'BASE TABLE' AND column_name IN
        ('world_id', 'timeline_id', 'session_id', 'process_id', 'snapshot_id', 'consolidation_id')`);
    const listed = new Set([...named(back), ...named(kept)]);
    expect(held.filter((name) => !listed.has(name))).toEqual([]);
    expect(
      await names(`SELECT coalesce(string_agg(tgrelid::regclass || '.' || tgname, ' '), 'none') AS name FROM pg_trigger
        WHERE tgrelid IN (SELECT ('clockgrove.' || store)::regclass FROM clockgrove.undo_stores())
          AND NOT tgisinternal AND tgtype & 32 = 0 AND pg_get_triggerdef(oid) NOT LIKE '%NOT clockgrove.taking_back()%'`),
    ).toEqual(["none"]);

    await database.applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const copies = () =>
      truthOf(
        fixture,
      )(`SELECT concat_ws(' ', EXISTS (SELECT FROM clockgrove.undo_images i WHERE i.timeline_id = l.timeline_id),
        EXISTS (SELECT FROM clockgrove.taken_back_rows r WHERE r.timeline_id = l.timeline_id))
        FROM clockgrove.undo_lines l WHERE (tenant_id, world_id) = ('tenant-a', 'world-a')`);
    expect(await copies()).toBe("t t");
    await truthOf(
      fixture,
    )(`INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id)
      VALUES ('tenant-a', 'world-a', 'brought.photo')`);
    expect(await copies()).toBe("f f");
  });
}, 60_000);
