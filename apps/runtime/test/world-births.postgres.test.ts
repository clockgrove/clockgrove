// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: one stored pack is born many times, each world with today's first state and events, its own identity and a fixed number of round trips
import {
  executeWorldCommand,
  reconstructBirthState,
  reconstructSeedProjectionHash,
} from "@clockgrove/application";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { canonicalSerialize } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  fingerprint,
  openTown,
  packBirth,
  partitionOf,
  start,
  TOWN,
} from "./kept-world-fixture.js";
import {
  advanceCommand,
  commandRequest,
  countingKernel,
  type DatabaseFixture,
  holdCluster,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

let cluster: Awaited<ReturnType<typeof holdCluster>>;
let fixture: DatabaseFixture;
beforeAll(async () => {
  cluster = await holdCluster((opened) => openTown(opened, 10));
  fixture = cluster.fixture;
}, 60_000);
afterAll(() => cluster?.close());

/** Every row of a world's journal and live state, in order; a tenant's own ID and wall times left out. */
const rowsOf = (worldId: string) => {
  const rows = (table: string, order: string, where = `x.world_id = '${worldId}'`) =>
    `(SELECT json_agg(to_jsonb(x) - ARRAY['tenant_id', 'recorded_at', 'created_at', 'updated_at', 'committed_at',
        'decided_at', 'journal_position', 'transaction_id', 'trace_id', 'event_bytes', 'command_id',
        'scheduled_by_command_id'] #- '{attribution,authorityDecisionId}'
        ORDER BY ${order}) FROM clockgrove.${table} x WHERE ${where})`;
  return `SELECT json_build_array(
    ${rows("events", "x.partition_sequence")}, ${rows("partition_states", "x.partition_id")},
    ${rows("partition_schedules", "x.due_at, x.priority, x.tie_break_key")},
    ${rows("partition_state_rows", "x.collection, x.row_key", `x.partition_id IN (SELECT partition_id FROM clockgrove.timeline_partitions WHERE world_id = '${worldId}')`)})`;
};

it("bears one pack three times beside today's birth, and an act in one world stays there", async () => {
  const world = await testWorld("wickerfold");
  const pack = packBirth(world);
  const truth = truthOf(fixture);
  const ids = ["case-a", "case-b", `case-${world.birth.world.worldId}`];
  const packRows = `SELECT count(*) || ' ' || (SELECT count(*) FROM clockgrove_birth.pack_births) || ' ' ||
    (SELECT count(*) FROM clockgrove_birth.birth_space_state) FROM clockgrove_birth.pack_artifact_resources`;
  const born = [];
  for (const caseId of ids) {
    born.push(await withClient(fixture.environment, (client) => start(client, pack, caseId)));
    expect(await truth(packRows)).toBe(`${world.birth.resources.length} 1 0`);
  }
  expect(new Set(born.flatMap((one) => [one.worldId, one.timelineId])).size).toBe(6);
  expect(await withClient(fixture.environment, (client) => start(client, pack, "case-a"))).toEqual(
    born[0],
  );

  // Today's birth of the pack, by its own path in its own tenant, is the expected side.
  const today = await provisionTestWorld(fixture, world, "principal-today");
  const expected = fingerprint(
    await truth(rowsOf(world.birth.world.worldId)),
    today.authorization.tenantId,
    ids[2]!,
  );
  expect(fingerprint(await truth(rowsOf(born[2]!.worldId)), TOWN, ids[2]!)).toBe(expected);

  const worlds = [today.partition.target.worldId, ...born.map((one) => one.worldId)];
  const read = () => Promise.all(worlds.map((worldId) => truth(rowsOf(worldId))));
  for (const [index, until] of [100_000n, 200_000n, 300_000n].entries()) {
    const before = await read();
    const played = await partitionOf(fixture, world, born[index]!);
    await withClient(fixture.environment, (client) =>
      executeWorldCommand(
        commandRequest(played, advanceCommand(played.world, `act-${index}`, until, null)),
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: played.behavior,
          kernel: countingKernel().kernel,
        },
      ),
    );
    const after = await read();
    expect(after.map((rows, at) => rows !== before[at])).toEqual(
      worlds.map((_, at) => at === index + 1),
    );
  }
  const clocks = `SELECT string_agg(simulation_time::text, ' ' ORDER BY simulation_time) FROM clockgrove.partition_states WHERE tenant_id = '${TOWN}'`;
  expect(await truth(clocks)).toBe("100000 200000 300000");
});

it("reads back the birth today's path stores, in its order, with the pack's own text untouched", async () => {
  for (const name of ["lamp-hall", "mirror-room+lookalikes"]) {
    const world = await testWorld(name);
    const caseId = `case-${world.birth.world.worldId}`;
    const today = await provisionTestWorld(fixture, world, "principal-today");
    const born = await withClient(fixture.environment, (client) =>
      start(client, packBirth(world), caseId, "person-3"),
    );
    const kept = await partitionOf(fixture, world, born);
    const [expected, stored] = await withClient(fixture.environment, async (client) => {
      const store = new PostgreSqlWorldProvisioningStore(client);
      const read = ({ authorization, partition }: typeof today) =>
        store.readBirth({ authorization, ...partition.target });
      return [await read(today), await read(kept)];
    });
    const said = ({ birth, seedResources }: typeof stored, tenantId: string) => {
      const resources = seedResources.map((one) => ({ ...one, bytes: [...one.bytes] }));
      return fingerprint(canonicalSerialize([birth, resources]), tenantId, caseId);
    };
    expect(said(stored, TOWN)).toBe(said(expected, today.authorization.tenantId));
    const { birth, seedResources } = stored;
    expect(reconstructBirthState(birth, seedResources, decodeResource).scriptedCognition).toEqual(
      world.birth.state.scriptedCognition,
    );
    expect(reconstructSeedProjectionHash(birth, seedResources, decodeResource)).toBe(
      birth.seedProjectionHash,
    );
  }
});

it("reads back the clock a starter chose, before anything has moved it", async () => {
  const world = await testWorld("wickerfold");
  for (const time of ["play", "own"] as const) {
    const birth = await withClient(fixture.environment, async (client) => {
      const born = await start(client, packBirth(world), `clock-${time}`, "person-4", false, time);
      const { authorization, partition } = await partitionOf(fixture, world, born);
      const store = new PostgreSqlWorldProvisioningStore(client);
      return (await store.readBirth({ authorization, ...partition.target })).birth;
    });
    expect(decodeCanonicalNode(birth.clockPolicy)).toMatchObject({ time });
  }
});

it("takes the same round trips for a small pack and a large one", async () => {
  const counts: number[][] = [];
  // The Lamp Hall has no private cognition.
  for (const name of ["lamp-hall", "mirror-room+lookalikes", "wickerfold"]) {
    const world = await testWorld(name);
    const pack = packBirth(world);
    await withClient(fixture.environment, async (client) => {
      let trips = 0;
      const counted: PostgreSqlClient = {
        query: (text, values) => {
          trips += 1;
          return client.query(text, values);
        },
      };
      await start(counted, pack, `count-1-${pack.genesis.artifact.packId}`, "person-2");
      trips = 0;
      await start(counted, pack, `count-2-${pack.genesis.artifact.packId}`, "person-2");
      counts.push([world.birth.resources.length, world.birth.seedCommands.length, trips]);
    });
  }
  expect(counts).toEqual([
    [9, 2, 13],
    [25, 0, 13],
    [138, 48, 13],
  ]);
});
