// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: a place owner's act writes the same bytes at 128, 1,280, 12,800 and 50,000 things, and puts no whole state together
import {
  executeWorldCommand,
  type JournalPostCommitNotifier,
  LivePartition,
} from "@clockgrove/application";
import { PostgreSqlPlaceJournal } from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { grownWorld, LAMP, replaceStoredState, settleLamp } from "./stored-state.js";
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

/** Every row the transactions since `first` wrote, as `table bytes`: what each row holds, unpacked. */
async function written(sql: (query: string) => Promise<string>, first: string) {
  const reads = await sql(`SELECT string_agg(format(
      'SELECT %L || '' '' || octet_length(record_send(t)) FROM clockgrove.%I t WHERE xmin::text::bigint >= ${first}',
      relname, relname), ' UNION ALL ' ORDER BY relname)
    FROM pg_class WHERE relnamespace = 'clockgrove'::regnamespace AND relkind = 'r'`);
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
    const { state, stored } = grownWorld(world, size);
    await sql(`SET session_replication_role = replica; ${replaceStoredState(partitionId, stored)}`);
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
    });
  });
  return rows;
}

it("writes one act's own rows, and the same bytes, however many things the world holds", async () => {
  const [smallest, ...larger] = await Promise.all(SIZES.map(actAt));
  expect(smallest!.map((row) => row.split(" ")[0])).toEqual(
    expect.arrayContaining(["journal_events", "partition_state_rows", "partition_states"]),
  );
  for (const rows of larger) expect(rows).toEqual(smallest);
}, 120_000);
