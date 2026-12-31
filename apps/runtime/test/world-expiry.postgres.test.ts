// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: a kept world makes its graph when first asked, starts only within its operator's rule, and is deleted once idle for as long as that rule allows
import {
  AuthorizationRefusedError,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  ProvisioningCaseConflictError,
  rebuildWorldGraph,
} from "@clockgrove/application";
import {
  MemoryR2Bucket,
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlKeptWorldStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldGraphStore,
  PostgreSqlWorldProvisioningStore,
  readActorHousehold,
  traverseWorldGraph,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { expireKeptWorlds, recoverPlayerMedia } from "../src/cloudflare-entry.js";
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
  connectionString,
  countingKernel,
  type DatabaseFixture,
  holdCluster,
  type ProvisionedPartition,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const PACK = "../packages/simulator/test/fixtures/neutral/fixture/reference";
const KEEPER = "fixture.keeper";
const DEPENDENT = "fixture.dependent";
let cluster: Awaited<ReturnType<typeof holdCluster>>;
let fixture: DatabaseFixture;
let truth: ReturnType<typeof truthOf>;
let world: Awaited<ReturnType<typeof testWorld>>;
let pack: ReturnType<typeof packBirth>;
beforeAll(async () => {
  cluster = await holdCluster((opened) => openTown(opened, 10));
  fixture = cluster.fixture;
  truth = truthOf(fixture);
  world = await testWorld(PACK);
  pack = packBirth(world);
}, 60_000);
afterAll(() => cluster?.close());

const act = (played: ProvisionedPartition, key: string, until: bigint) =>
  withClient(fixture.environment, (client) =>
    executeWorldCommand(commandRequest(played, advanceCommand(played.world, key, until, null)), {
      journal: new PostgreSqlWorldCommandJournal(client),
      behavior: played.behavior,
      kernel: countingKernel().kernel,
    }),
  );

const born = (caseId: string, person?: string, guest?: boolean) =>
  withClient(fixture.environment, (client) => start(client, pack, caseId, person, guest));

/** The step the Worker's cron runs. */
const expire = (bucket?: MemoryR2Bucket, bindings = {}) =>
  expireKeptWorlds({
    HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
    ARTIFACTS_BUCKET: bucket,
    ...bindings,
  } as unknown as Parameters<typeof expireKeptWorlds>[0]);

it("answers every graph read as today's birth does, making the graph when first asked", async () => {
  const today = await provisionTestWorld(fixture, world, "principal-today");
  const kept: ProvisionedPartition[] = [];
  for (const caseId of ["walked", "household", "played"])
    kept.push(await partitionOf(fixture, world, await born(caseId)));
  const [walked, household, played] = kept as [
    ProvisionedPartition,
    ProvisionedPartition,
    ProvisionedPartition,
  ];
  const nodes = ({ partition }: ProvisionedPartition) =>
    truth(
      `SELECT count(*) FROM clockgrove.graph_nodes WHERE world_id = '${partition.target.worldId}'`,
    );
  /** What a read says, without the world's own IDs and wall times. */
  const said = (value: unknown, { authorization }: ProvisionedPartition) =>
    fingerprint(JSON.stringify(value), authorization.tenantId, "no case")
      .replace(/\d{4}-\d\d-\d\dT[0-9:.]+(?:Z|\+00:00)/gu, "TIME")
      .replace(/first-move-\d/gu, "first-move");
  // Rooms and feelings read placements inside other functions, never as the runtime itself.
  const placements = async ({ authorization, partition }: ProvisionedPartition) => {
    const { tenantId, worldId, timelineId } = partition.target;
    const answer =
      await truth(`SET app.tenant_id = '${tenantId}'; SET app.principal_id = '${authorization.principalId}';
        SET app.privacy_ceiling = '${JSON.stringify(authorization.privacyCeiling)}';
        SELECT jsonb_agg(p ORDER BY actor_id) FROM clockgrove.space_placements('${tenantId}', '${worldId}', '${timelineId}') p`);
    return JSON.parse(answer.split("\n").at(-1)!) as unknown[];
  };
  const walk = async (of: ProvisionedPartition) =>
    said(
      await withClient(fixture.environment, (client) =>
        traverseWorldGraph(client, of.authorization, of.partition.target, {
          startNodeId: DEPENDENT,
          edgeTypes: ["located-in", "parent-of", "member-of"],
          direction: "both",
          maxDepth: 3,
          maxNodes: 256,
        }),
      ),
      of,
    );
  const family = async (of: ProvisionedPartition) =>
    said(
      await withClient(fixture.environment, (client) =>
        readActorHousehold(client, of.authorization, {
          scope: of.partition.target,
          actorId: KEEPER,
        } as never),
      ),
      of,
    );

  const placed = await placements(today);
  expect(placed.length).toBeGreaterThan(0);
  expect(await placements(walked)).toEqual(placed);
  for (const one of kept) expect(await nodes(one)).toBe("0");
  expect(await walk(walked)).toBe(await walk(today));
  expect(await nodes(walked)).toBe(await nodes(today));
  expect(await family(household)).toBe(await family(today));

  // The first act that moves someone adds to the birth graph, asked for before or not.
  const graph = async (of: ProvisionedPartition) => {
    const rows = (table: string, order: string) =>
      `(SELECT json_agg(to_jsonb(x) - ARRAY['tenant_id', 'recorded_from', 'recorded_to', 'created_at'] ORDER BY ${order})
          FROM clockgrove.${table} x WHERE world_id = '${of.partition.target.worldId}')`;
    return said(
      JSON.parse(
        await truth(
          `SELECT json_build_array(${rows("graph_nodes", "node_id")}, ${rows("graph_edges", "from_node, edge_type, valid_from, to_node")})`,
        ),
      ),
      of,
    );
  };
  for (const [at, one] of [today, walked, played].entries())
    await act(one, `first-move-${at}`, 8_726_400_600n);
  const moved = await graph(today);
  expect(moved).toMatch(/"valid_to":\s?"?\d/u);
  expect(await graph(walked)).toBe(moved);
  expect(await graph(played)).toBe(moved);
  expect(await placements(played)).toEqual(await placements(today));

  // The stored birth is read back whole: a rebuild from the journal finds every row already there.
  const { target, route } = played.partition;
  const system = {
    ...played.authorization,
    principalId: `system:world:${target.worldId}` as typeof played.authorization.principalId,
  };
  const rebuilt = await withClient(fixture.environment, (client) =>
    rebuildWorldGraph(
      system,
      { ...target, partitions: [route] },
      {
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, system),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
        store: new PostgreSqlWorldGraphStore(client),
      },
    ),
  );
  expect(rebuilt).toMatchObject({ changed: 0, done: true });
  expect(rebuilt.events).toBeGreaterThan(1);
});

it("starts a world only within the rule a town's owner set, and says why not", async () => {
  // The town's own world is one nobody keeps. `host` owns it, and the world `kept` too.
  const [town, kept] = [await born("town", "town"), await born("kept", "bea")];
  await truth(`DELETE FROM clockgrove_birth.kept_worlds WHERE world_id = '${town.worldId}';
    DELETE FROM clockgrove_birth.world_start_rules;
    INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
        membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
      SELECT DISTINCT ON (world_id) tenant_id, world_id, timeline_id, space_id, 'host', 'owner-' || world_id,
        'persona-' || world_id, ARRAY['owner'], '{}'::text[],
        '{"version":1,"allowedCategories":["public_scene"]}'::jsonb, now()
      FROM clockgrove.timeline_partitions WHERE world_id IN ('${town.worldId}', '${kept.worldId}')`);
  await expect(born("ana-1", "ana")).rejects.toThrow(
    "This world's operator has not said how many worlds one person may keep",
  );

  const { authorization } = await partitionOf(fixture, world, town);
  const configure = (worldId: string, principal: string, worldsPerPerson: number) =>
    withClient(fixture.environment, (client) =>
      new PostgreSqlKeptWorldStore(client).configure(
        { ...authorization, principalId: principal as typeof authorization.principalId },
        worldId,
        { worldsPerPerson },
      ),
    );
  await expect(configure(kept.worldId, "host", 9)).rejects.toThrow(AuthorizationRefusedError);
  await expect(configure(town.worldId, "system:other", 9)).rejects.toThrow(
    AuthorizationRefusedError,
  );
  await configure(town.worldId, "host", 1);
  const storedRule = () =>
    truth(`SELECT to_jsonb(r) - 'tenant_id' FROM (
      SELECT * FROM clockgrove_birth.world_start_rules JOIN clockgrove_birth.guest_limits USING (tenant_id)
    ) r`);
  const salt = await truth("SELECT alias_salt FROM clockgrove_birth.world_start_rules");
  expect(salt).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const expectedRule = (limit: number) =>
    `{"alias_salt": "${salt}", "guest_limit": 1024, "guest_idle_days": 14, "person_idle_days": 365, "worlds_per_person": ${limit}}`;
  expect(await storedRule()).toBe(expectedRule(1));

  const first = await born("ana-1", "ana");
  await expect(born("ana-2", "ana")).rejects.toThrow(
    "You already keep as many worlds as this world allows one person.",
  );
  expect(await born("ana-1", "ana")).toEqual(first);
  await expect(born("ana-1", "ben")).rejects.toThrow(ProvisioningCaseConflictError);
  expect((await born("ben-1", "ben")).worldId).not.toBe(first.worldId);
  // Two starts at once cannot both take the one place left.
  await configure(town.worldId, "host", 2);
  expect(await storedRule()).toBe(expectedRule(2));
  const both = await Promise.allSettled([born("ana-3", "ana"), born("ana-4", "ana")]);
  expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
});

it("deletes the worlds idle for longer than the rule allows and no others", async () => {
  await truth(`DELETE FROM clockgrove_birth.world_start_rules;
    INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person) VALUES ('${TOWN}', 100)`);
  const worlds = new Map<string, ProvisionedPartition>();
  const make = async (name: string, guest: boolean) =>
    worlds.set(name, await partitionOf(fixture, world, await born(`idle-${name}`, "cy", guest)));
  const guests = ["guest-idle", "guest-played", "guest-waiting", "guest-returned", "guest-recent"];
  for (const name of guests) await make(name, true);
  for (const name of ["person-idle", "person-recent"]) await make(name, false);
  const idOf = (name: string) => worlds.get(name)!.partition.target.worldId;
  await act(worlds.get("guest-played")!, "played-long-ago", 8_726_400_600n);
  // The last act in each of these worlds is now `days` old; a decision is immutable, so triggers are off.
  const age = (name: string, days: number) =>
    truth(`SET session_replication_role = replica;
      UPDATE clockgrove.authority_decisions SET decided_at = decided_at - interval '${days} days' WHERE world_id = '${idOf(name)}';
      UPDATE clockgrove_birth.kept_worlds SET played_at = played_at - interval '${days} days' WHERE world_id = '${idOf(name)}'`);
  for (const name of guests) await age(name, name === "guest-recent" ? 13 : 15);
  await age("person-idle", 366);
  await age("person-recent", 364);
  await withClient(fixture.environment, async (client) => {
    const { authorization, partition } = worlds.get("guest-waiting")!;
    await new PostgreSqlKeptWorldStore(client).markPlayed(
      authorization,
      partition.target.worldId,
      true,
    );
  });
  await truth(
    `UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '9 years' WHERE waiting`,
  );
  // An act counts as play even though nothing told the keeper of it.
  await act(worlds.get("guest-returned")!, "came-back", 100_000n);

  /** Rows naming each world, over every table that has a world. */
  const rows = async () => {
    const counts = await truth(`SELECT string_agg(format(
        'SELECT world_id, count(*) AS n FROM %s GROUP BY 1', c.oid::regclass), ' UNION ALL ')
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'world_id'
     WHERE c.relkind = 'r' AND c.relnamespace::regnamespace::text LIKE 'clockgrove%'`);
    const all = JSON.parse(
      await truth(`SELECT json_object_agg(world_id, n) FROM
        (SELECT world_id, sum(n) AS n FROM (${counts}) every GROUP BY 1) AS summed`),
    ) as Record<string, number>;
    return [...worlds.keys()].map((name) => all[idOf(name)] ?? 0);
  };
  /** The bytes of every Clockgrove table. PostgreSQL's own catalogs grow with its statistics. */
  const size = async () => {
    await truth("VACUUM FULL");
    return Number(
      await truth(`SELECT sum(pg_total_relation_size(oid)) FROM pg_class
        WHERE relkind = 'r' AND relnamespace::regnamespace::text LIKE 'clockgrove%'`),
    );
  };
  const [rowsBefore, sizeBefore] = [await rows(), await size()];
  // The scheduled recovery pass also runs on worlds that never took player files.
  await recoverPlayerMedia({
    HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
  } as unknown as Parameters<typeof recoverPlayerMedia>[0]);
  expect(await expire()).toEqual({ worlds: 3, objects: 0 });
  expect(await expire()).toEqual({ worlds: 0, objects: 0 });
  const gone = ["guest-idle", "guest-played", "person-idle"];
  expect(await rows()).toEqual(
    [...worlds.keys()].map((name, at) => (gone.includes(name) ? 0 : rowsBefore[at])),
  );
  // A statistics worker's snapshot holds back deleted rows for as long as it is open.
  await expect.poll(size, { timeout: 30_000 }).toBeLessThan(sizeBefore);
  // A world left over still plays, and the person may start the deleted one's case afresh.
  await act(worlds.get("guest-waiting")!, "still-here", 200_000n);
  expect((await born("idle-guest-idle", "cy", true)).worldId).toBe(idOf("guest-idle"));
});

it("deletes a world with stored objects at once, and an object only when no world names it", async () => {
  await truth(`DELETE FROM clockgrove_birth.world_start_rules;
    INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person) VALUES ('${TOWN}', 100)`);
  const [first, second, late] = [
    await partitionOf(fixture, world, await born("stores-first", "di", true)),
    await partitionOf(fixture, world, await born("stores-second", "di", true)),
    await partitionOf(fixture, world, await born("stores-late", "di", true)),
  ];
  const bucket = new MemoryR2Bucket();
  const stored = <T>(use: (store: PostgreSqlArtifactStore) => Promise<T>) =>
    withClient(fixture.environment, (client) =>
      use(new PostgreSqlArtifactStore(client, { bucket })),
    );
  const picture = ({ partition: { target, route } }: ProvisionedPartition, text: string) => ({
    ...target,
    partitionId: route.partitionId,
    spaceId: route.spaceId,
    artifactId: `${target.worldId}:${text}` as never,
    bytes: new TextEncoder().encode(text),
    mediaType: "image/png",
    privacyClass: "public_scene" as const,
    retentionClass: "durable" as const,
  });
  const put = (of: ProvisionedPartition, text: string) =>
    stored((store) => store.put(of.authorization, picture(of, text)));
  const read = async (of: ProvisionedPartition, text: string) =>
    new TextDecoder().decode(
      (await stored((store) => store.get(of.authorization, picture(of, text)))).bytes,
    );
  const idle = ({ partition }: ProvisionedPartition) =>
    truth(`UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '15 days'
      WHERE world_id = '${partition.target.worldId}'`);
  await put(first, "own");
  await put(first, "shared");
  await put(second, "shared");

  await idle(first);
  const previous = "a".repeat(64);
  const current = "b".repeat(64);
  for (const definition of [previous, current])
    await truth(
      `SELECT clockgrove.register_world_play('${TOWN}', '${first.partition.target.worldId}', '${definition}')`,
    );
  const destinations = new Set<string>();
  let fail = true;
  const bindings = {
    GUEST_DEFINITION: current,
    RUNTIME_ORIGIN: "https://world.example",
    ASSETS_BUCKET: {},
    GUEST_DO: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        async fetch(request: Request) {
          expect(name).toBe("living-guests");
          const digest = request.headers.get("clockgrove-guest-digest")!;
          destinations.add(digest);
          return new Response(null, { status: fail && digest === previous ? 503 : 204 });
        },
      }),
    },
  };
  await expect(expire(bucket, bindings)).rejects.toThrow("World play cleanup failed");
  expect(bucket.objects.size).toBe(1);
  destinations.clear();
  fail = false;
  expect(await expire(bucket, bindings)).toEqual({ worlds: 0, objects: 0 });
  expect(destinations).toEqual(new Set([previous, current]));
  expect(await read(second, "shared")).toBe("shared");
  expect(bucket.objects.size).toBe(1);
  // The world is gone, not half gone: nobody can come back to it without what it stored.
  const back = withClient(fixture.environment, (client) =>
    new PostgreSqlKeptWorldStore(client).markPlayed(
      first.authorization,
      first.partition.target.worldId,
      true,
    ),
  );
  expect(await back).toBe(false);

  // Another world stores the same bytes while the last copy's object is being deleted.
  await idle(second);
  let racing: Promise<unknown> | undefined;
  const uploaded = Promise.withResolvers<void>();
  const [upload, remove] = [bucket.put.bind(bucket), bucket.delete.bind(bucket)];
  bucket.put = async (...object) => {
    await upload(...object);
    uploaded.resolve();
  };
  bucket.delete = async (key) => {
    racing = put(late, "shared");
    await uploaded.promise;
    await remove(key);
  };
  expect(await expire(bucket)).toEqual({ worlds: 1, objects: 1 });
  await racing;
  expect(await read(late, "shared")).toBe("shared");
});
