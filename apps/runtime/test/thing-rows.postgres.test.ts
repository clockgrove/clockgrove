// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: an act in a kept world of materials writes the same bytes, undo images too, at 128, 1,280, 12,800 and 50,000 things, and puts no whole state together
import {
  decodePartitionState,
  encodePartitionState,
  executeWorldCommand,
  type JournalPostCommitNotifier,
  LivePartition,
  worldStateHash,
} from "@clockgrove/application";
import { PostgreSqlPlaceJournal } from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import {
  decodeStored,
  grownWorld,
  LAMP,
  replaceStoredState,
  settleLamp,
  storedState,
  withMaterials,
} from "./stored-state.js";
import {
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const SIZES = [128, 1_280, 12_800, 50_000] as const;
/** The one ceiling on things, lifted for this file: the owner refuses to open a larger world. */
vi.mock(import("@clockgrove/domain"), async (original) => ({
  ...(await original()),
  WORLD_MAX_THINGS: 50_000 as never,
}));
const PRINCIPAL = "principal-thing-rows";

/**
 * Every row the transactions since `first` wrote, as `table bytes`: what each row holds, unpacked. An
 * image's times count without their fractions, whose last zeros JSON drops, and an undo point is left
 * out: it lists whatever other transactions were open.
 */
async function written(sql: (query: string) => Promise<string>, first: string) {
  const reads = await sql(`SELECT string_agg(format(
      'SELECT %L || '' '' || octet_length(%s) FROM clockgrove.%I t WHERE xmin::text::bigint >= ${first}',
      relname, CASE relname WHEN 'undo_images'
        THEN $$regexp_replace(concat(store, row_key, was), '(:\\d\\d)\\.\\d+', '\\1', 'g')$$
        ELSE 'record_send(t)' END, relname), ' UNION ALL ' ORDER BY relname)
    FROM pg_class WHERE relnamespace = 'clockgrove'::regnamespace AND relkind = 'r'
     AND relname <> 'undo_points'`);
  return (await sql(reads)).split("\n").sort();
}

/** Grows the fixture world to `size` things, moves its lamp, and gives every row that wrote. */
async function actAt(size: number): Promise<string[]> {
  let rows: string[] = [];
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture");
    const provisioned = await provisionTestWorld(fixture, world, PRINCIPAL);
    const { partitionId } = provisioned.partition.route;
    const sql = truthOf(fixture);
    const grown = grownWorld(world, size);
    const state = withMaterials(grown.state);
    const stored = encodePartitionState({ ...decodePartitionState(grown.stored), state });
    const materials = state.elements!.fuels.length;
    await sql(`SET session_replication_role = replica; ${replaceStoredState(partitionId, stored)}`);
    await sql(`INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id)
      SELECT tenant_id, world_id, timeline_id FROM clockgrove.timelines`);
    const begun = vi.spyOn(LivePartition.prototype, "begin");
    await withClient(fixture.environment, async (client) => {
      const notify = vi.fn(async (..._: Parameters<JournalPostCommitNotifier["notify"]>) => {});
      const journal = new PostgreSqlPlaceJournal(client, {
        ownerGeneration: 0n,
        notifier: { notify },
      });
      const settle = (id: string, x: string, revision: bigint) =>
        executeWorldCommand(
          commandRequest(provisioned, settleLamp(world, PRINCIPAL, id, x, revision)),
          { journal, behavior: provisioned.behavior },
        );
      // The first act reads the place and makes its world live; the next finds it so.
      expect((await settle("settle-lamp-1", "305", state.revision)).value).toMatchObject({
        status: "committed",
      });
      const first = await sql("SELECT pg_snapshot_xmax(pg_current_snapshot())");
      expect((await settle("settle-lamp-2", "310", state.revision + 1n)).outcome).toBe("committed");
      expect([journal.loads, journal.actsWritten]).toEqual([1, 2]);
      // Whoever is told of the act is handed the lamp as it stood before it.
      const before = notify.mock.lastCall![4]!;
      expect([...before.keys()]).toEqual([LAMP]);
      expect(before.get(LAMP)!.pose.coordinates[0]).toBe(305n);
      expect((begun.mock.contexts.at(-1) as LivePartition).steps()!.materialized).toBe(0);
      rows = await written(sql, first);
      expect(
        await sql(`SELECT count(*) FILTER (WHERE collection = 'thing') || '|' ||
            string_agg(row_key, ',') FILTER (WHERE xmin::text::bigint >= ${first})
          FROM clockgrove.partition_state_rows`),
      ).toBe(`${size}|${LAMP}`);
      expect(
        await sql(`SELECT string_agg(n || '', '|') FROM (SELECT count(*) AS n
          FROM clockgrove.partition_state_rows WHERE collection IN ('fuel', 'mass', 'reading')
          GROUP BY collection) AS counted`),
      ).toBe([materials, materials, materials].join("|"));
      const [hash, left] = JSON.parse(
        await sql(`SELECT jsonb_build_array(state_hash, ${storedState()})
          FROM clockgrove.partition_states WHERE partition_id = '${partitionId}'`),
      ) as [string, unknown];
      expect(worldStateHash(decodeStored(left).state)).toBe(hash);
    });
  });
  return rows;
}

it("writes one act's own rows, and the same bytes, however many things the world holds", async () => {
  const [smallest, ...larger] = await Promise.all(SIZES.map(actAt));
  expect(smallest!.map((row) => row.split(" ")[0])).toEqual(
    expect.arrayContaining([
      ...["journal_events", "partition_state_rows", "partition_states"],
      ...["undo_images", "undo_images"],
    ]),
  );
  for (const rows of larger) expect(rows).toEqual(smallest);
}, 120_000);
