// test-tier: 1
// test-seconds: 2
// test-claim: A failing cold pack read cannot strand or fail another request for the same hash.
// test-reason: Overlap two PostgreSQL sessions with independent transaction outcomes.
import { expect, it } from "vitest";
import {
  contentFor,
  heldContent,
} from "../../../packages/persistence/src/postgres-pack-content.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

it("isolates overlapping cold pack reads across PostgreSQL sessions", async () => {
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { tools, environment } = fixture;
    await database.applyMigrations(tools, environment);
    const pack = { packId: "pack", packVersion: "1", contentHash: "a".repeat(64) };
    await truthOf(fixture)(`
      INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant', 'test');
      INSERT INTO clockgrove_birth.pack_artifacts VALUES
        ('tenant','pack','1',repeat('a',64),'test',repeat('b',64),repeat('c',64),repeat('d',64),'test',
         DEFAULT,'{"facts":[{"subject":"hall","fact":"color","value":"blue"}]}');
    `);
    await withClient(environment, async (failed) => {
      await failed.query("BEGIN");
      await expect(failed.query("SELECT 1/0")).rejects.toMatchObject({ code: "22012" });
      await withClient(
        environment,
        async (healthy) => {
          const first = contentFor(failed, "tenant", pack);
          const pending = heldContent(pack.contentHash);
          const second = contentFor(healthy, "tenant", pack);
          const [failure, success] = await Promise.allSettled([first, second]);
          expect(failure).toMatchObject({ status: "rejected", reason: { code: "25P02" } });
          expect(success).toEqual({
            status: "fulfilled",
            value: {
              resources: [],
              facts: [{ subject: "hall", fact: "color", value: "blue" }],
            },
          });
          expect(pending).toBeUndefined();
          expect(heldContent(pack.contentHash)).toBe(await second);
        },
        environment.PGDATABASE,
        environment.PGUSER,
      );
    });
  });
});
