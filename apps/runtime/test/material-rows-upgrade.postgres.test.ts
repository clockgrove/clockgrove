// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: the upgrade that gives materials and households rows stores each world, and every state an undo or a copy goes back to, as the application writes it, keeps a hash older than rows, and refuses a changed document
import { readdirSync, readFileSync } from "node:fs";
import {
  decodeStateRows,
  encodePartitionState,
  previousWorldStateHash,
} from "@clockgrove/application";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import {
  grownWorld,
  LAMP,
  replaceStoredState,
  storedInHeader,
  withMaterials,
} from "./stored-state.js";
import {
  type DatabaseFixture,
  kernelModel,
  provisionTestWorld,
  testWorld,
  truthOf,
} from "./world-fixture.js";

const migrations = new URL("../../../db/migrations/", import.meta.url);
const upgrade = readFileSync(
  new URL(
    readdirSync(migrations).find((name) => name.endsWith("-give-materials-rows.sql"))!,
    migrations,
  ),
  "utf8",
);
const PRINCIPAL = "principal-material-rows";

it("gives a stored world, its undo images and its fork history the rows the application writes", async () => {
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture");
    const { partition } = await provisionTestWorld(fixture, world, PRINCIPAL);
    const { partitionId } = partition.route;
    const { tenantId, worldId, timelineId } = partition.target;
    const sql = truthOf(fixture);
    const { schedules, random: randomState } = kernelModel(world);
    /** A world of 60 things and three households in an order of their own, `wet` one soaked and less the last `gone`. */
    const state = (wet: number, gone: number): WorldState => {
      const grown = withMaterials(grownWorld(world, 60).state);
      const elements = grown.elements!;
      const fuels = elements.fuels.slice(0, elements.fuels.length - gone);
      const things = Object.fromEntries(
        fuels.map(({ id }, at) => [
          id,
          { ...elements.things[id]!, ...(at === wet && { wetness: "soaked" as const }) },
        ]),
      );
      const homes = {
        households: ["reed", "ash", "\u{10000}", "\uE000"].slice(0, gone > 0 ? 2 : 4),
      };
      return {
        ...grown,
        // A row of its own before and after the upgrade, which each act changes too.
        entities: grown.entities.map((entity) =>
          entity.objectId === LAMP
            ? { ...entity, physics: { ...entity.physics!, mass: 5 + wet + gone } }
            : entity,
        ),
        elements: { ...elements, fuels, things, masses: elements.masses!.slice(0, fuels.length) },
        lifecycle: { entries: [], lineage: [], ...grown.lifecycle, ...homes } as never,
      };
    };
    // The third holds few enough of both for its header, and the next more again.
    const states = [state(0, 0), state(1, 0), state(1, 40), state(2, 0), state(3, 1)];
    const documents = states.map((each) => ({ state: each, schedules, randomState }));
    // The first was written before issue 1964, whose hash covers the whole state in any layout.
    const older = { stateHash: previousWorldStateHash(states[0]!) };
    const [born, ...acts] = documents.map((each, at) =>
      replaceStoredState(partitionId, { ...storedInHeader(each), ...(at === 0 && older) }),
    );
    await sql(`SET session_replication_role = replica; ${born}`);
    await sql(`INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id)
      SELECT tenant_id, world_id, timeline_id FROM clockgrove.timelines`);
    // Each act as the release before wrote it, with the images and the history its triggers keep. The
    // first point is before any act.
    const points: string[] = [];
    for (const act of ["", ...acts])
      points.push(
        (
          await sql(`BEGIN;
            INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, entry, xid, seen)
              VALUES ('${tenantId}', '${worldId}', '${timelineId}', '${PRINCIPAL}', false, pg_current_xact_id(), pg_current_snapshot());
            ${act}
            SELECT quote_literal(pg_current_xact_id()) || '::xid8, ' || quote_literal(pg_current_snapshot()) || '::pg_snapshot';
            COMMIT;`)
        )
          .split("\n")
          .find((line) => line.includes("::xid8"))!,
      );
    const apply = () => sql(`BEGIN; SET LOCAL ROLE clockgrove_migrator; ${upgrade} COMMIT;`);

    const documentHash = `(SELECT document_hash FROM clockgrove.partition_states WHERE partition_id = '${partitionId}')`;
    const recorded = await sql(`SELECT ${documentHash}`);
    const record = (hash: string) =>
      sql(`SET session_replication_role = replica;
        UPDATE clockgrove.partition_states SET document_hash = '${hash}' WHERE partition_id = '${partitionId}'`);
    await record("0".repeat(64));
    await expect(apply()).rejects.toThrow(/does not match its document hash/u);
    await record(recorded);
    await apply();

    const line = (output: string) =>
      JSON.parse(output.split("\n").find((one) => one.startsWith("{"))!);
    const expected = (at: number) => {
      const { document, documentHash, stateHash, rows } = encodePartitionState(documents[at]!);
      return { document, documentHash, stateHash, rows, ...(at === 0 && older) };
    };
    const written = (kept: { rows: unknown }) => ({ ...kept, rows: decodeStateRows(kept.rows) });
    const columns = `'document', document, 'documentHash', document_hash, 'stateHash', state_hash`;
    const stored = async () =>
      written(
        line(
          await sql(`SELECT jsonb_build_object(${columns},
              'rows', clockgrove.read_partition_rows(tenant_id, timeline_id, partition_id))
            FROM clockgrove.partition_states WHERE partition_id = '${partitionId}'`),
        ),
      );
    expect(await stored()).toEqual(expected(4));

    // A copy at an act reads the state that act left.
    for (const [at, point] of points.entries()) {
      const cut = line(
        await sql(`SELECT jsonb_build_object(${columns}, 'rows', clockgrove.fork_rows_at('${tenantId}',
            '${timelineId}', ${point}) -> '${partitionId}')
          FROM (SELECT * FROM (SELECT change_id, was->'document' AS document, was->>'document_hash' AS document_hash,
                  was->>'state_hash' AS state_hash, xid FROM clockgrove.fork_row_changes WHERE store = 'partition_states'
                UNION ALL SELECT 9223372036854775807, document, document_hash, state_hash, NULL
                  FROM clockgrove.partition_states WHERE partition_id = '${partitionId}') AS versions
             WHERE xid IS NULL OR xid <> (ARRAY[${point.split(", ")[0]}])[1] AND NOT pg_visible_in_snapshot(xid, ${point.slice(point.indexOf(", ") + 2)})
             ORDER BY change_id LIMIT 1) AS held`),
      );
      expect(written(cut)).toEqual(expected(at));
    }

    // Each undo goes back to the state before its act, the last act's first.
    const opened = {
      tenantId,
      timelineId,
      commandId: "undo",
      route: { partitionId, spaceId: partition.route.spaceId },
    };
    for (const at of [3, 2, 1, 0]) {
      await sql(`BEGIN;
        SELECT set_config('app.tenant_id', '${tenantId}', true), set_config('app.principal_id', '${PRINCIPAL}', true),
          set_config('app.journal_command', '${JSON.stringify(opened)}', true);
        SELECT clockgrove.take_back('{"kind": "undo"}', false);
        COMMIT;`);
      expect(await stored()).toEqual(expected(at));
    }
  });
}, 60_000);
