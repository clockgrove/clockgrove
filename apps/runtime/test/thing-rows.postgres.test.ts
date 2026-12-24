// test-tier: 1
// test-seconds: 40
// test-claim: one act writes the same bytes to PostgreSQL at 128, 1,280, 12,800 and 50,000 things
// test-reason: the 50,000-thing world is written, read and hashed whole once, which takes most of the time
import {
  encodePartitionState,
  executeWorldCommand,
  type WorldKernel,
} from "@clockgrove/application";
import { createWorldState, type WorldEntity } from "@clockgrove/domain";
import { executeWorldKernel, LiveWorld } from "@clockgrove/kernel";
import { PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { replaceStoredState } from "./stored-state.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  kernelModel,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const SIZES = [128, 1_280, 12_800, 50_000] as const;
const PRINCIPAL = "principal-thing-rows";
const LAMP = "beacon.lamp";

/** The act runs on the live world's rows, as its owner runs it at every size (issue 1964). */
const kernel: WorldKernel = (input) => {
  const live = LiveWorld.from(input.partition.state);
  return executeWorldKernel(
    { ...input, partition: { ...input.partition, state: live.state } },
    { mode: "production", live },
  );
};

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
    const { state, schedules, random } = kernelModel(world);
    const lamp = {
      ...state.entities.find((entity) => entity.objectId === LAMP)!,
      physics: { movable: true, mass: 5, material: "brass", shape: "box", breakable: false },
    } as WorldEntity;
    const far = Array.from({ length: size - state.entities.length }, (_, index) => ({
      ...lamp,
      objectId: `far.${String(index).padStart(5, "0")}`,
      spaceId: "beacon.store",
      pose: { ...lamp.pose, frameId: "beacon.store" },
    }));
    const grown = encodePartitionState({
      state: createWorldState({
        ...state,
        entities: [...state.entities.map((e) => (e.objectId === LAMP ? lamp : e)), ...far],
      } as typeof state),
      schedules,
      randomState: random,
    });
    await sql(replaceStoredState(partitionId, grown));
    await withClient(fixture.environment, async (client) => {
      const first = await sql("SELECT pg_snapshot_xmax(pg_current_snapshot())");
      const base = advanceCommand(world, "settle-lamp", 0n, state.revision);
      const result = await executeWorldCommand(
        commandRequest(provisioned, {
          ...base,
          type: "object.move_within_space",
          attribution: {
            ...base.attribution,
            principalId: PRINCIPAL,
            effectiveActorId: PRINCIPAL,
          },
          payload: {
            schemaVersion: 1,
            objectId: LAMP,
            pose: { frameId: "frame-hall", frameVersion: 1, coordinates: ["310", "100"] },
          },
        } as typeof base),
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: provisioned.behavior,
          kernel,
        },
      );
      expect(result.outcome).toBe("committed");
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
  const [least, ...larger] = SIZES;
  const smallest = await actAt(least);
  expect(smallest.map((row) => row.split(" ")[0])).toEqual(
    expect.arrayContaining(["events", "partition_state_rows", "partition_states"]),
  );
  for (const size of larger) expect(await actAt(size)).toEqual(smallest);
}, 120_000);
