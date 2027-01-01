// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: one stored pack is born many times, each world with today's first state and events, its own identity and one wire statement, with atomic admission and distinct concurrent deals
import {
  executeWorldCommand,
  reconstructBirthState,
  reconstructSeedProjectionHash,
  startWorld,
} from "@clockgrove/application";
import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalSerialize } from "@clockgrove/kernel";
import {
  PostgreSqlKeptWorldStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { LocalDatabaseFixture } from "../local/world.js";
import {
  fingerprint,
  openTown,
  packBirth,
  partitionOf,
  start,
  TOWN,
} from "./kept-world-fixture.js";
import { placesWorld } from "./places-fixture.js";
import {
  advanceCommand,
  commandRequest,
  countingKernel,
  type DatabaseFixture,
  holdCluster,
  provisioningRequest,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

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

const birthStatement = "SELECT clockgrove.start_private_world($1,$2,$3,$4,$5) AS answer";

async function onWire(
  run: (environment: DatabaseFixture["environment"], statements: RoundTrip[]) => Promise<void>,
) {
  await (fixture as LocalDatabaseFixture).withLoopbackTransport(async (port) => {
    const trips: RoundTrip[] = [];
    const proxy = await distantDatabase(port, { delayMs: 0, sent: wire([], undefined, trips) });
    const environment = {
      ...fixture.environment,
      PGPORT: String(proxy.port),
      PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
    };
    try {
      await run(environment, trips);
    } finally {
      await proxy.close();
    }
  });
}

it("reads one warm birth on the wire without access to pack content", async () => {
  const counts: number[][] = [];
  const truth = truthOf(fixture);
  await onWire(async (environment, trips) => {
    for (const name of ["lamp-hall", "mirror-room+lookalikes", "wickerfold", "places"]) {
      const world = name === "places" ? await placesWorld({ places: 3 }) : await testWorld(name);
      const pack = packBirth(world);
      await withClient(environment, async (client) => {
        trips.length = 0;
        await start(client, pack, `count-1-${name}`, "person-2");
        if (name === "places")
          expect(trips.map((t) => t.statement)).toEqual([birthStatement, birthStatement]);
        // Reading the identity columns is enough. A resource or shared document read must fail.
        await truth(`REVOKE SELECT ON clockgrove_birth.pack_artifact_resources,clockgrove_birth.pack_births,clockgrove_birth.pack_artifacts FROM clockgrove_runtime;
            GRANT SELECT (tenant_id,pack_id,pack_version) ON clockgrove_birth.pack_births TO clockgrove_runtime;
            GRANT SELECT (tenant_id,pack_id,pack_version,content_hash) ON clockgrove_birth.pack_artifacts TO clockgrove_runtime`);
        try {
          trips.length = 0;
          const born = await start(client, pack, `count-2-${name}`, "person-2");
          expect(trips.map((t) => t.statement)).toEqual([birthStatement]);
          expect(
            await truth(
              `SELECT count(*) FROM clockgrove.partition_states WHERE world_id='${born.worldId}'`,
            ),
          ).toBe(name === "places" ? "3" : "1");
          if (name !== "places")
            counts.push([
              world.birth.resources.length,
              world.birth.seedCommands.length,
              trips.length,
            ]);
        } finally {
          await truth(
            "GRANT SELECT ON clockgrove_birth.pack_artifact_resources,clockgrove_birth.pack_births,clockgrove_birth.pack_artifacts TO clockgrove_runtime",
          );
        }
      });
    }
  });
  expect(counts).toEqual([
    [9, 2, 1],
    [25, 0, 1],
    [138, 48, 1],
  ]);
});

it("checks rollback after a late refusal and replays a concurrent key once", async () => {
  const world = await testWorld("fixture");
  const pack = packBirth(world);
  const authorization = {
    ...provisioningRequest(world, "host", "").authorization,
    tenantId: decodeOpaqueId(TOWN, "TenantId"),
  };
  const truth = truthOf(fixture);
  const counts = () =>
    truth(`SELECT concat_ws(' ',${["worlds", "timelines", "timeline_partitions", "partition_states", "partition_schedules", "journal_events"].map((table) => `(SELECT count(*) FROM clockgrove.${table} WHERE tenant_id='${TOWN}')`)},
    ${["pack_births", "pack_artifacts", "pack_artifact_resources", "kept_worlds", "provisioning_cases", "pack_installations", "world_birth_states"].map((table) => `(SELECT count(*) FROM clockgrove_birth.${table} WHERE tenant_id='${TOWN}')`)})`);
  const before = await counts();
  await expect(
    withClient(fixture.environment, (client) =>
      startWorld(
        {
          authorization,
          caseId: "rollback",
          pack,
          keeper: { personId: "host", guest: false },
          from: { townWorldId: "missing", entry: "one" },
        },
        new PostgreSqlKeptWorldStore(client),
      ),
    ),
  ).rejects.toThrow("Only someone who may act");
  expect(await counts()).toBe(before);
  const retry = () =>
    withClient(fixture.environment, (client) => start(client, pack, "rollback", "retry"));
  const [a, b] = await Promise.all([retry(), retry()]);
  expect(a).toEqual(b);
  expect(
    await truth(
      `SELECT count(*) FROM clockgrove_birth.kept_worlds WHERE tenant_id='${TOWN}' AND person_id='retry'`,
    ),
  ).toBe("1");
});

it("returns the caller's worlds at the limit and still replays the key", async () => {
  const pack = packBirth(await testWorld("lamp-hall"));
  const truth = truthOf(fixture);
  await truth(
    `UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=1 WHERE tenant_id='${TOWN}'`,
  );
  try {
    await withClient(fixture.environment, async (client) => {
      const born = await start(client, pack, "only", "host");

      await expect(start(client, pack, "extra", "host")).rejects.toMatchObject({
        code: "WORLD_LIMIT_REACHED",
        worlds: [born.worldId],
        message: `You already keep as many worlds as this world allows one person. You keep ${born.worldId}. You can give up a world to make room.`,
      });
      expect(await start(client, pack, "only", "host")).toEqual(born);
    });
  } finally {
    await truth(
      `UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=10 WHERE tenant_id='${TOWN}'`,
    );
  }
});

it("takes distinct deals under the town lock and never deals on replay", async () => {
  const world = await testWorld("fixture");
  const pack = packBirth(world);
  const { authorization, partition } = await provisionTestWorld(fixture, world, "dealer");
  const { tenantId, worldId, timelineId } = partition.target;
  const truth = truthOf(fixture);
  await truth(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${tenantId}','other');
    INSERT INTO clockgrove_birth.world_start_rules(tenant_id,worlds_per_person) VALUES ('${tenantId}',2);
    INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    SELECT '${tenantId}','${worldId}','${timelineId}','${partition.route.spaceId}',id,'member-'||id,'player-'||id,ARRAY['player'],ARRAY['runtime:world-command'],'{"version":1,"allowedCategories":["public_scene"]}',now()
    FROM unnest(ARRAY['dealer','other']) id`);
  const deals: (string | null)[] = [];
  await onWire(async (environment, statements) => {
    const deal = (caseId: string, person: string) =>
      withClient(environment, (client) =>
        startWorld(
          {
            authorization: { ...authorization, principalId: decodeOpaqueId(person, "PrincipalId") },
            caseId,
            pack,
            keeper: { personId: person, guest: false },
            from: { townWorldId: worldId, entry: "one" },
          },
          {
            start: (input) =>
              new PostgreSqlKeptWorldStore(client).start({
                ...input,
                deal: (cursor) => {
                  deals.push(cursor);
                  return { start: input, next: String(Number(cursor) + 1) };
                },
              }),
          },
        ),
      );
    const [a, b] = await Promise.all([deal("first-deal", "dealer"), deal("second-deal", "other")]);
    expect(a.worldId).not.toEqual(b.worldId);
    const perClient = Map.groupBy(statements, (item) => item.connection);
    expect([...perClient.values()].map((rows) => rows.map((r) => r.statement))).toEqual([
      [birthStatement, birthStatement],
      [birthStatement, birthStatement],
    ]);
    statements.length = 0;
    expect(await deal("first-deal", "dealer")).toEqual(a);
    expect(statements.map((r) => r.statement)).toEqual([birthStatement]);
  });
  expect(deals).toEqual([null, "1"]);
  expect(
    await truth(`SELECT private_deal_cursor FROM clockgrove.worlds WHERE world_id='${worldId}'`),
  ).toBe("2");
});
