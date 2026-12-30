import { glob, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { applyMigrations, psqlQuery, withSavedDatabase } from "../../../scripts/database/lib.mjs";
import { openLocalSave, type SaveOptions } from "./local-save.js";
import type { LocalDatabaseFixture } from "./world.js";

/** A saved cluster belongs to just one local town. Never start its public launcher or Worker. */
export async function clearPrivate(pack: string, options: SaveOptions) {
  const save = await openLocalSave(await realpath(pack), undefined, options);
  try {
    await withSavedDatabase(save.database)(
      async ({ tools, environment }: LocalDatabaseFixture) => {
        await applyMigrations(tools, environment);
        const sql = (query: string): Promise<string> => psqlQuery(tools, environment, query);
        const count = (await sql("SELECT count(*) FROM clockgrove_birth.kept_worlds")).trim();
        console.log(
          `Clearing ${count} private worlds and their guest tokens and passes in ${save.directory}. Keeping the shared world.`,
        );
        await sql(`BEGIN;
          SET LOCAL ROLE clockgrove_migrator;
          INSERT INTO clockgrove_birth.expired_objects (tenant_id, storage_key)
            SELECT DISTINCT a.tenant_id, a.storage_key FROM clockgrove.artifact_references a
            JOIN clockgrove_birth.kept_worlds k USING (tenant_id, world_id)
            WHERE a.storage_key IS NOT NULL;
          UPDATE clockgrove_birth.kept_worlds SET expiring = true;
          SELECT clockgrove.delete_kept_worlds(tenant_id, array_agg(world_id))
            FROM clockgrove_birth.kept_worlds GROUP BY tenant_id;
          COMMIT;`);
        // Leave the cleanup queue intact so the Worker can complete interrupted work.
        const retired = await sql(
          "SELECT DISTINCT digest FROM clockgrove_birth.expired_play WHERE expired_at IS NOT NULL",
        );
        const root = join(save.root, "guests");
        const towns = new Set<string>();
        for await (const file of glob("visitors/*/visitors.sqlite", { cwd: root })) {
          using db = new DatabaseSync(join(root, file));
          for (const row of db.prepare("SELECT world FROM homes").all())
            towns.add(String(row.world));
          db.exec(
            "PRAGMA secure_delete=ON; BEGIN; UPDATE private_generation SET generation=hex(randomblob(16))",
          );
          const forget = db.prepare("DELETE FROM guest_actions WHERE owner GLOB ?");
          for (const digest of retired.split("\n")) if (digest) forget.run(digest + ":*");
          db.exec("COMMIT");
        }
        for await (const file of glob("*/games.sqlite", { cwd: root })) {
          using db = new DatabaseSync(join(root, file));
          db.exec("PRAGMA secure_delete=ON");
          db.prepare(`DELETE FROM guest_passes WHERE game_id IS NULL
            AND json_extract(subject, '$.world.worldId') NOT IN (SELECT value FROM json_each(?))`).run(
            JSON.stringify([...towns]),
          );
        }
      },
      // Same bound as the database harness for one offline operation.
      { deadlineMs: 5 * 60_000 },
    );
  } finally {
    await save.close();
  }
}
