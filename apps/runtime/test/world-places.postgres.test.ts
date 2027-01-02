// test-tier: 1
// test-seconds: 62
// test-claim: A world of declared places runs one owner and one record to each; a crossing is one
//   message with a receipt, and clock, weather, news and causes reach across places as recorded
//   Speech screening follows the speaker across rooms of a place with unjoined observers.
// test-reason: A crossing is what PostgreSQL commits in two partitions and a queue message between,
//   which the pure kernel tests cannot show.

import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import {
  broughtObjectId,
  decodeCanonicalNode,
  encodeCanonicalNode,
  inspectEvent,
  type JournalExecuteResult,
  placeMessages,
  provisionWorld,
  readingOrder,
  rebuildWorldGraph,
  startWorld,
  storedPackBirth,
} from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling, type ObjectId } from "@clockgrove/contracts";
import { madeAmountId } from "@clockgrove/domain";
import { lifecycleChildId } from "@clockgrove/kernel";
import {
  beginMediaDeletion,
  forgetBroughtMedia,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlKeptWorldStore,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldGraphStore,
  PostgreSqlWorldProvisioningStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import { decodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import { restoreElsewhere } from "../../../packages/persistence/src/postgres-undo.js";
import { divisionDisagreement } from "../../../packages/simulator/src/genesis.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { submitOwnedWorldCommand } from "../src/cloudflare-entry.js";
import { recordCommittedPerceptions } from "../src/perceptions.js";
import { runtimeRouteName } from "../src/routing.js";
import { WorldCatchingUpError, type WorldCommandInput } from "../src/world-commands.js";
import { liveRuntime } from "./live-runtime.js";
import {
  basket,
  coin,
  larder,
  placeOwners,
  placesSource,
  placesWorld,
  room,
  satchel,
  traveller,
  withOpening,
} from "./places-fixture.js";
import { roundsGame } from "./rounds-game.js";
import { visitorFixture } from "./visitor-fixture.js";
import {
  advanceCommand,
  connectionString,
  type DatabaseFixture,
  type ProvisionedPartition,
  provisionTestWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";

/** The one ceiling on a place's things, which a test lowers to have a place that is full. */
const limits = vi.hoisted(() => ({ things: Number.POSITIVE_INFINITY }));
vi.mock(import("@clockgrove/domain"), async (original) => {
  const domain = await original();
  return Object.defineProperty({ ...domain }, "WORLD_MAX_THINGS", {
    get: () => Math.min(limits.things, domain.WORLD_MAX_THINGS),
    enumerable: true,
  });
});

type Declared = NonNullable<Parameters<NonNullable<Options["change"]>>[0]>;
type Options = Parameters<typeof placesWorld>[0];
type Played = ReturnType<typeof placeOwners> & {
  readonly sql: ReturnType<typeof truthOf>;
  readonly client: PostgreSqlClient;
  readonly provisioned: ProvisionedPartition;
  readonly environment: DatabaseFixture["environment"];
  readonly world: Awaited<ReturnType<typeof placesWorld>>;
  /** Where each thing is, by place; what is on the way is in none. */
  readonly where: () => Promise<Record<string, string>>;
  /** What each place recorded, in its own order. */
  readonly events: (types?: string) => Promise<Recorded[]>;
  /** Records what everyone perceived of what was committed since the last call. */
  readonly perceive: () => Promise<void>;
};
interface Recorded {
  readonly id: string;
  readonly type: string;
  readonly place: string;
  readonly cause: string | null;
  readonly payload: Record<string, never>;
}

async function play(options: Options, test: (played: Played) => Promise<void>) {
  const world = await placesWorld(options);
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const provisioned = await provisionTestWorld(fixture, world, "principal-places");
    const sql = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const committed: JournalExecuteResult[] = [];
      const owners = placeOwners(client, provisioned, sql, async (result) => {
        committed.push(result);
      });
      const perceive = async () => {
        for (const result of committed.splice(0))
          await recordCommittedPerceptions(client, new PostgreSqlArtifactStore(client), result);
      };
      const where = async () =>
        JSON.parse(
          await sql(`SELECT coalesce(json_object_agg(row_key, regexp_replace(partition_id, '^.*:', '')), '{}')
            FROM clockgrove.partition_state_rows WHERE collection = 'thing'`),
        );
      const events = async (types = "place\\..*") =>
        (
          JSON.parse(
            await sql(`SELECT coalesce(json_agg(json_build_object('id', event_id, 'type', event_type,
                'place', space_id, 'cause', causation_id, 'payload', payload->'kernelEvent')
                ORDER BY space_id, partition_sequence), '[]')
              FROM clockgrove.events WHERE event_type ~ '^(${types})$'`),
          ) as Recorded[]
        ).map((event) => ({
          ...event,
          payload:
            event.payload && (decodeCanonicalNode(event.payload) as { payload: never }).payload,
        }));
      const read = { events, perceive, sql, where };
      const { environment } = fixture;
      await test({ ...owners, ...read, client, environment, provisioned, world });
    });
  });
}

const done = async (result: ReturnType<Played["act"]>) => {
  const { value } = await result;
  expect(value.status, inspect(value)).toBe("committed");
};

/** Puts the coin in the satchel and the satchel in the traveller's hands. */
async function pack({ act }: Played, index: number) {
  const put = { objectId: coin(index), containerId: satchel(index) };
  await done(act(index, `coin-${index}`, "containment.put", put));
  const take = { objectId: satchel(index), containerId: traveller(index) };
  await done(act(index, `satchel-${index}`, "containment.put", take));
}

/** Advances by `span` from birth. */
const later = ({ world }: Played, span: bigint) => ({
  targetTime: world.birth.state.simulationTime + span,
  maxInputs: 64,
  maxEvents: 256,
});

const depart = (index: number, to: number) => ({
  objectId: traveller(index),
  toSpaceId: room(to),
  reason: "To see the sea.",
});

it("runs a pack that declares no places as one, and each declared place on its own", async () => {
  const states = `SELECT json_object_agg(regexp_replace(partition_id, '^.*:', ''), revision)
    FROM clockgrove.partition_states`;
  await play({ places: 2, declared: false }, async (played) => {
    expect(Object.keys(JSON.parse(await played.sql(states)))).toEqual([room(0)]);
    expect(new Set(Object.values(await played.where()))).toEqual(new Set([room(0)]));
    expect(played.world.birth.state).not.toHaveProperty("place");
    // Nothing is elsewhere, so nobody can be sent there and a clock is told to nobody.
    expect((await played.act(0, "leave", "place.depart", depart(0, 1))).outcome).toBe("rejected");
  });
  await play({ places: 3 }, async (played) => {
    const born = JSON.parse(await played.sql(states));
    expect(Object.keys(born).sort()).toEqual([room(0), room(1), room(2)]);
    const found = await played.where();
    for (const at of [0, 1, 2])
      for (const id of [traveller(at), satchel(at), coin(at)]) expect(found[id]).toBe(room(at));
    // An act writes its own place's order and record, and no other's.
    await pack(played, 1);
    const now = JSON.parse(await played.sql(states));
    expect(now).toEqual({ ...born, [room(1)]: born[room(1)] + 2 });
  });
}, 60_000);

it("starts a private world of many places from one opening, each with its own rule state", async () => {
  const openingMs = 2_000n;
  const seeded = await placesSource({ places: 2, openingMs });
  const { source, artifact, birth } = await withOpening(seeded);
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const { tenantId, worldId, timelineId } = birth.world;
    const authorization = {
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      principalId: decodeOpaqueId("installer", "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
    };
    const sql = truthOf(fixture);
    await sql(`INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenantId}', 'town');
      INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('${tenantId}', 'installer');
      INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person) VALUES ('${tenantId}', 1)`);
    await withClient(fixture.environment, async (client) => {
      await provisionWorld(
        { authorization, caseId: "install", artifact, source },
        {
          store: new PostgreSqlWorldProvisioningStore(client),
          genesis: { seed: async () => ({ ok: true, birth }) },
          decodeResource,
        },
      );
      const kept = new PostgreSqlKeptWorldStore(client);
      const pack = storedPackBirth(
        await kept.readTown(authorization, { worldId, timelineId }),
        decodeResource,
      );
      const born = await startWorld(
        { authorization, caseId: "kept", pack, keeper: { personId: "player", guest: false } },
        kept,
      );
      const rows = JSON.parse(
        await sql(`SELECT json_agg(json_build_array(state.space_id, state.simulation_time::text,
              cursor.covered_sequence = head.head_sequence, cursor.carry ? 'cooldowns')
              ORDER BY state.space_id)
            FROM clockgrove.partition_states state
            JOIN clockgrove.timeline_partitions head USING (tenant_id, world_id, timeline_id, partition_id)
            JOIN clockgrove.rule_pass_cursors cursor USING (tenant_id, world_id, timeline_id, partition_id)
           WHERE state.world_id = '${born.worldId}'`),
      );
      const arrived = `${birth.state.simulationTime + openingMs}`;
      expect(rows).toEqual([room(0), room(1)].map((id) => [id, arrived, true, true]));
    });
  });
}, 60_000);

it.each<[string, (places: Declared) => Declared]>([
  ["leaves a space out", ([first]) => [first!]],
  ["names a space twice", ([first, second]) => [first!, { ...second!, spaces: first!.spaces }]],
  ["starts elsewhere than its pack", ([first, second]) => [second!, first!]],
])("refuses a pack that %s", async (_, change) => {
  await expect(placesWorld({ places: 2, change })).rejects.toThrow(/seeding refused|pack build/u);
});

it("divides no world whose water is driven by a latch that ended in another place", async () => {
  const water = { levels: ["Dry.", "Wet."], level: 0, deepAt: 1, every: 1, spaceId: room(1) };
  const world = await placesWorld({
    places: 2,
    visitors: {
      entities: [{ id: satchel(1), name: "satchel", description: "A satchel." }],
      fastenings: [{ id: "sluice", kind: "latch", on: { entityId: satchel(1) }, withstands: 5 }],
      waters: [{ ...water, driver: { fasteningId: "sluice" } }],
    },
  });
  const ports = createSimulatorPackPorts({ sha256: sha256Hex });
  const pack = await validateWorldPack(world.source, ports);
  if (!pack.ok) throw new Error(pack.error.message);
  const { state, schedules } = world.birth;
  const ended = (index: number) => {
    const entities = state.entities.map((entity) =>
      entity.objectId === satchel(1)
        ? { ...entity, spaceId: room(index), pose: { ...entity.pose, frameId: room(index) } }
        : entity,
    );
    const left = { ...state, entities } as never;
    return divisionDisagreement(world.source, pack.value, world.behavior, left, schedules);
  };
  expect(ended(1)).toBeUndefined();
  expect(ended(0)).toMatch(`${satchel(1)}, which drives a water of place`);
});

it("sends a traveller with all they carry to another place, once", async () => {
  await play({ places: 3 }, async (played) => {
    const { act, answer, deliver, events, messages, where } = played;
    await pack(played, 1);
    const theirs = [traveller(1), satchel(1), coin(1)];
    const away = () =>
      withClientTransaction(
        played.client,
        { authorization: played.provisioned.authorization },
        async () =>
          (
            await restoreElsewhere(
              played.client,
              {
                ...played.scopeOf(room(1)),
                partitionId: decodeOpaqueId(played.partitionOf(1), "PartitionId"),
              },
              theirs,
            )
          )
            .map((t) => t.objectId)
            .sort(),
      );
    expect(await away()).toEqual([]);
    await done(act(1, "leave", "place.depart", depart(1, 2)));
    // On the way they are nowhere, and neither place waits for the other.
    expect(await away()).toEqual([...theirs].sort());
    const between = await where();
    expect(theirs.map((id) => between[id])).toEqual([undefined, undefined, undefined]);
    for (const index of [1, 2])
      await done(act(index, `rain-free-${index}`, "world.advance", later(played, 1_000n)));

    const [arrival, ...others] = await messages("leave");
    expect(others).toEqual([]);
    const first = await answer(arrival!.scope, arrival!.message);
    expect(await answer(arrival!.scope, arrival!.message)).toEqual(first);
    await deliver();
    expect(await away()).toEqual([...theirs].sort());
    const now = await where();
    expect(theirs.map((id) => now[id])).toEqual([room(2), room(2), room(2)]);
    const crossing = await events();
    expect(crossing).toMatchObject([
      { place: room(1), type: "place.departed", cause: null },
      { place: room(2), type: "place.arrived", cause: crossing[0]!.id },
    ]);
    // What was inside what still is.
    await done(
      act(2, "take", "containment.remove", { objectId: coin(1), containerId: satchel(1) }),
    );
  });
}, 60_000);

it("puts a traveller back where they stood when the other place cannot hold them", async () => {
  await play({ places: 2 }, async (played) => {
    const { act, answer, deliver, events, messages, where } = played;
    await pack(played, 0);
    limits.things = 5;
    await done(act(0, "leave", "place.depart", depart(0, 1)));
    const [arrival] = await messages("leave");
    const refused = await answer(arrival!.scope, arrival!.message);
    expect(await answer(arrival!.scope, arrival!.message)).toEqual(refused);
    // Turned away, they are still on the way until their own place has recorded the return.
    expect((await where())[traveller(0)]).toBeUndefined();
    // Their own place has less room by then, takes them back all the same and is not stuck with them.
    limits.things = 2;
    await deliver();
    const now = await where();
    for (const id of [traveller(0), satchel(0), coin(0)]) expect(now[id]).toBe(room(0));
    const recorded = await events();
    expect(recorded).toMatchObject([
      { type: "place.departed", place: room(0) },
      { type: "place.returned", place: room(0), cause: recorded[2]!.id },
      { type: "place.refused", place: room(1), cause: recorded[0]!.id },
    ]);
    expect(recorded[1]!.payload).toMatchObject({ check: "place.things-full" });
    await done(act(0, "again", "place.depart", depart(0, 1)));
    limits.things = Number.POSITIVE_INFINITY;
  });
}, 60_000);

it("keeps a player who has no membership of another place in the one they entered, saying so", async () => {
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, route, identity } = await visitorFixture(fixture, "places");
    const at = "FROM clockgrove.partition_states WHERE document::text LIKE '%beacon.below%'";
    const go = async (key: string, act: string | object = key, type?: string) =>
      (await submit(key, act, BigInt(await sql(`SELECT revision ${at}`)), identity, type)).value;
    // Whoever enters is a member of the first room alone, but plays wherever the pack lets a body in.
    const { visitorSpaceId } = (await submit("join")).value as any;
    expect([route.spaceId, visitorSpaceId]).toEqual(["beacon.gallery", "beacon.hall"]);
    const [done, hammer] = [{ status: "committed" }, { kind: "pickup", objectId: "beacon.hammer" }];
    expect(await go("take", hammer)).toMatchObject(done);
    const chair = { objectId: "beacon.chair", disposition: "discard" };
    const outside = { refusal: { check: "place.other-room" } };
    expect(await go("retire", chair, "object.retire")).toMatchObject(outside);
    expect(await go("north")).toMatchObject(done);
    expect(await go("up")).toMatchObject({ status: "refused", refusal: { code: "other-place" } });
  });
}, 60_000);

/** Two rooms share a place, whose owner is named by the first of them. */
const sharing = (places: Declared) => [
  { placeId: "house", spaces: [room(0), room(1)] },
  { ...places[2]!, placeId: "garden" },
];

it("reaches the owner of the place a request names, and no object for the whole world", async () => {
  await play({ places: 3, change: sharing, escaped: true }, async (played) => {
    const { act, deliver, provisioned, scopeOf, where } = played;
    const reached: unknown[] = [];
    const env = {
      HYPERDRIVE: { connectionString: connectionString(played.environment) },
      get WORLD_DO(): never {
        throw new Error("a request does not pass through the whole world");
      },
      SPACE_DO: {
        idFromName: (name: string) => name,
        get: (name: string) => ({
          submitWorldCommand: async (
            { scope, room: asked }: WorldCommandInput,
            { spaceId }: { spaceId: string },
          ) => {
            reached.push([name, scope.spaceId, spaceId, asked]);
            return { ok: true, value: { outcome: "committed" } };
          },
        }),
      },
    };
    for (const index of [0, 1, 2]) {
      const scope = scopeOf(room(index));
      const grants = ["runtime:world-move-object"];
      await submitOwnedWorldCommand(
        env as never,
        { scope, command: { type: "place.depart", attribution: {} } } as never,
        { ...provisioned.authorization, ...scope, worldMembershipId: "member", grants } as never,
      );
    }
    const owner = (index: number) => runtimeRouteName("space", scopeOf(room(index)));
    // The owner runs its whole place, and is told which room of it the caller was checked for.
    expect(reached).toEqual([
      [await owner(0), room(0), room(0), undefined],
      [await owner(0), room(0), room(0), room(1)],
      [await owner(2), room(2), room(2), undefined],
    ]);

    // The world's own command, as a rule's, sends whoever is in any room of the place.
    await done(act(0, "sent", "place.depart", depart(1, 2)));
    await deliver();
    expect((await where())[traveller(1)]).toBe(room(2));
    for (const [mismatches] of await played.replay(await played.records()))
      expect(mismatches).toEqual([]);
  });
}, 60_000);

it("lets whoever may act in a room that is not its place's first do so there alone", async () => {
  const [photograph, recording] = [{ needsLight: false }, { needsPlayer: false }].map((needs) => ({
    ...{ becomes: "a keepsake", ...needs, perVisitor: 3, worldTotal: 9 },
  }));
  const visitors = { bringing: { level: "words", photograph, recording } };
  await play({ places: 3, change: sharing, stocked: true, visitors }, async (played) => {
    const { client, owner, revisionOf, scopeOf, sql } = played;
    const { authorization } = played.provisioned;
    await using live = await liveRuntime(played);
    const rights = ["command", "observe", "inspect", "move-object"];
    const grants = rights.map((right) => `runtime:world-${right}`);
    await live.join(room(1), "second-room", grants);
    const ask = (path: string, body: object = {}) => live.ask(path, room(1), body);

    // What the server builds for the second room is for the place it is in, however often it is asked.
    const give = async (intentId: string, index: number, expectedRevision: bigint) =>
      ask("gift", {
        ...{ intentId, fromObjectId: larder(index), objectId: basket(index), resourceKind: "food" },
        expectedRevision: expectedRevision.toString(),
      });
    const before = await revisionOf(0);
    const [status, given] = await give("supper", 1, before);
    expect([status, given], inspect(given)).toMatchObject([200, { status: "committed" }]);
    expect(await give("supper", 1, before)).toEqual([200, given]);
    expect(await revisionOf(0)).toBe(before + 1n);
    const built = await owner.prepareBuilt(
      scopeOf(room(1)),
      authorization.principalId,
      decodeOpaqueId("built", "CommandId"),
      (fields) => ({ ...fields, scope: scopeOf(room(1)), command: {} }) as never,
      { revision: true },
    );
    const { routingEpoch } = await owner.reader.route(authorization, scopeOf(room(0)));
    const epochs = { routingEpoch, authorityEpoch: routingEpoch };
    expect(built).toMatchObject({ input: { epochs, expectedRevision: before + 1n } });

    // Neither what stands in the room beside it, nor that room itself, is theirs to change.
    const next = await revisionOf(0);
    expect((await give("not-mine", 0, next))[1]).toMatchObject({ status: "rejected" });
    const retire = (objectId: string) => {
      const fields = { objectId, disposition: "discard" };
      return live.submit(room(1), `retire-${objectId}`, "object.retire", fields, next);
    };
    const outside = { status: "refused", refusal: { check: "place.other-room" } };
    expect((await retire(satchel(0))).value).toMatchObject(outside);
    const sent = live.submit(room(1), "sent", "place.depart", depart(0, 2), next);
    expect((await sent).value).toMatchObject(outside);
    expect((await retire(satchel(1))).value).toMatchObject({ status: "committed" });

    // Why something happened is read where the place's record is, and kept as asked of their room.
    const { commandId } = given as { commandId: string };
    expect(await ask("why", { commandId })).toMatchObject([200, { commandId }]);
    expect((await ask("causal-chain", { commandId }))[0]).toBe(200);
    expect(
      await sql(`SELECT string_agg(DISTINCT space_id || ' ' || reason_code, ',')
        FROM clockgrove.inspector_accesses`),
    ).toBe(`${room(1)} served`);

    // They may look into the place, told of the room they asked of, but have no body there: a player
    // is let in by the first room, where the body would stand.
    expect(await ask("visitors/state", { remember: false })).toMatchObject([
      200,
      { command: { spaceId: room(1), partitionRevision: (await revisionOf(0)).toString() } },
    ]);
    const join = (index: number, key: string) => live.submit(room(index), key, "visitor.join", {});
    expect((await join(1, "join")).value).toMatchObject({ refusal: { code: "other-room" } });
    for (const index of [0, 2]) await live.join(room(index), `room-${index}`, grants);
    expect((await join(2, "garden")).value).toMatchObject({ refusal: { code: "other-place" } });
    await done(join(0, "joined"));
    expect(await ask("visitors/state")).toMatchObject([409, { ok: false }]);
    expect(await live.ask("visitors/state", room(0), {})).toMatchObject([200, { ok: true }]);
    expect(await ask("visitors/map")).toMatchObject([200, { spaceId: room(1) }]);

    // Another member, who is an owner in the second room alone, may delete what a player brought only
    // where they ask as its member. Whoever brought it does so by any room of the place.
    const { tenantId, worldId } = scopeOf(room(0));
    const item = randomUUID();
    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
        VALUES ('${tenantId}', '${worldId}', '${authorization.principalId}', false);
      INSERT INTO clockgrove.media_items (tenant_id, world_id, item_id, principal_id, kind, state, words)
        VALUES ('${tenantId}', '${worldId}', '${item}', '${authorization.principalId}', 'photo', 'words', 'A boat');
      INSERT INTO clockgrove.tenant_principals VALUES ('${tenantId}', 'other');
      INSERT INTO clockgrove.world_memberships SELECT (jsonb_populate_record(m, jsonb_build_object('principal_id', 'other',
        'membership_id', 'other-' || space_id, 'persona_id', 'other', 'roles',
        jsonb_build_array(CASE space_id WHEN '${room(1)}' THEN 'owner' ELSE 'member' END)))).*
        FROM clockgrove.world_memberships m WHERE persona_id IN ('second-room-persona', 'room-0-persona', 'room-2-persona')`);
    await done(live.submit(room(0), "bring", "visitor.bring", { item }));
    const other = { ...authorization, principalId: decodeOpaqueId("other", "PrincipalId") };
    const begin = (as: typeof authorization, index: number) =>
      beginMediaDeletion(client, as, scopeOf(room(index)), item);
    expect([await begin(other, 0), await begin(other, 1)]).toEqual([false, true]);
    expect(await begin(authorization, 1)).toBe(true);
    const brought = { thing: broughtObjectId(item), here: true, elsewhere: false };
    const forgotten = await withClientTransaction(client, { authorization }, () =>
      forgetBroughtMedia(client, authorization, scopeOf(room(1)), item),
    );
    expect(forgotten).toMatchObject({ brought });
    await done(live.submit(room(1), "out", "visitor.withdraw", { thing: brought.thing }));

    // Whoever started the world puts another out by a room of the place players are in, and by no other
    // place, which would leave the body where it stands.
    await sql(
      "UPDATE clockgrove.world_memberships SET roles = '{member}' WHERE persona_id = 'other'",
    );
    const remove = async (index: number) => [
      (await live.ask("private-worlds/remove", room(index), { personId: "other" }))[0],
      await sql(`SELECT count(*) FROM clockgrove.world_memberships
        WHERE persona_id = 'other' AND revoked_at IS NULL`),
    ];
    expect(await remove(2)).toEqual([403, "3"]);
    expect(await remove(1)).toEqual([200, "0"]);
  });
}, 60_000);

it("gives a person one body, whichever room lets them in", async () => {
  await play({ places: 3, change: sharing, visitors: { entrySpaceId: room(1) } }, async (all) => {
    await using live = await liveRuntime(all);
    for (const index of [0, 1])
      await live.join(room(index), `room-${index}`, ["runtime:world-command"]);
    const act = (index: number, key: string, type = "visitor.join") =>
      live.submit(room(index), key, type, {});
    const refused = { refusal: { code: "already-here" } };
    await done(act(1, "by-entry"));
    expect((await act(0, "by-first")).value).toMatchObject(refused);
    await done(act(1, "out", "visitor.leave"));
    await done(act(0, "by-first-now"));
    expect((await act(1, "entry-again")).value).toMatchObject(refused);
  });
}, 60_000);

/** A house of two rooms and a garden, which players walk between with a coin in hand. */
const walking = {
  ...{ places: 3, change: sharing },
  visitors: {
    playerNeeds: {},
    maximumPlayers: 1,
    spaces: [
      { exits: [{ name: "on", to: room(1) }] },
      {
        exits: [
          { name: "on", to: room(2) },
          { name: "back", to: room(0) },
        ],
      },
      { exits: [{ name: "back", to: room(1) }] },
    ].map((ways, index) => ({
      ...{ id: room(index), name: `Room ${index}`, description: "A bare room.", ...ways },
    })),
    entities: [
      { id: coin(0), name: "coin", description: "A coin." },
      { id: traveller(0), name: "traveller", description: "A traveller." },
    ],
    mobility: {
      archetypes: [{ id: "places.thing-kind", mobility: "world" }],
      acceptsGifts: [traveller(0)],
      bindings: [
        {
          ...{ policyId: "places.hands", policyVersion: "1" },
          ...{ scopeType: "world", scopeId: "clockgrove.places-world" },
          rules: Object.fromEntries(
            ["drop", "pickup", "give", "moveWithinSpace", "crossSpace"].map((act) => [
              act,
              "allow",
            ]),
          ),
        },
      ],
    },
  },
};
const guest = ["runtime:world-command", "runtime:world-observe"];

it("counts unjoined observers in the speaker's room across a shared partition", async () => {
  const visitors = { ...walking.visitors, entrySpaceId: room(1) };
  await play({ ...walking, visitors }, async (played) => {
    const { sql, scopeOf, provisioned } = played;
    await using live = await liveRuntime(played);
    const { tenantId, worldId, timelineId } = scopeOf(room(0));
    await sql(`INSERT INTO clockgrove.tenant_principals VALUES ('${tenantId}', 'other')`);
    await live.join(room(0), "house", guest);
    await live.join(room(1), "observer", ["runtime:world-observe"], "other");
    const watched = async (index = 0) =>
      (
        await sql(`SET ROLE clockgrove_runtime;
      SET app.tenant_id = '${tenantId}';
      SET app.principal_id = '${provisioned.authorization.principalId}';
      SELECT clockgrove.watched_entry('${tenantId}', '${worldId}', '${timelineId}', '${room(index)}')`)
      )
        .split("\n")
        .at(-1);
    await done(live.submit(room(0), "in", "visitor.join", {}));
    const move = (exit: string) =>
      played
        .revisionOf(0)
        .then((revision) => done(live.submit(room(0), exit, "visitor.move", { exit }, revision)));
    await move("back");
    expect(await watched()).toBe("f");
    await move("on");
    expect(await watched()).toBe("t");
    await done(live.submit(room(0), "out", "visitor.leave", {}));
    await live.join(room(1), "away", guest);
    await done(live.submit(room(1), "rejoin", "visitor.join", {}));
    await sql(
      "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='other'",
    );
    expect(await watched(1)).toBe("f");
    await live.join(room(0), "also-home", ["runtime:world-observe"], "other");
    expect(await watched(1)).toBe("f");
    await sql("UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE principal_id='other'");
    expect(await watched(1)).toBe("t");
  });
}, 60_000);

it("logs the refusal code without player words or reason", async () => {
  await play(walking, async (played) => {
    await using live = await liveRuntime(played);
    await live.join(room(0), "house", guest);
    const command = advanceCommand(played.world, "before-joining", 0n, null);
    const response = await live.ask("commands", room(0), {
      routingEpoch: "0",
      authorityEpoch: "0",
      command: encodeCanonicalNode({
        ...command,
        type: "visitor.say",
        attribution: {
          ...command.attribution,
          worldMembershipId: "house-member",
          personaId: "house-persona",
          effectiveActorId: "house-persona",
        },
        payload: { schemaVersion: 1, text: "Home again" },
      }),
    });
    expect(response[0], inspect(response)).toBe(409);
    const record = live.logger.records.find(({ event }) => event === "world_command_answered");
    expect(record).toMatchObject({ outcome: "rejected", code: "not-joined" });
    expect(JSON.stringify(record)).not.toMatch(/Home again|Join as a visitor first|reason/u);
  });
});

it("waits for the arrival while the destination is stepping due time", async () => {
  await play(walking, async (played) => {
    const { owner, messages, deliver, revisionOf, sql } = played;
    await using live = await liveRuntime(played);
    await live.join(room(0), "house", guest);
    await live.join(room(2), "garden", guest);
    await done(live.submit(room(0), "enter", "visitor.join", {}));
    const move = async (from: number, key: string, exit: string) =>
      done(live.submit(room(from), key, "visitor.move", { exit }, await revisionOf(from)));
    await move(0, "hall", "on");
    await move(0, "out", "on");
    const outside = () => live.submit(room(2), "outside", "visitor.say", { text: "Hello" });
    await expect(outside()).rejects.toBeInstanceOf(WorldCatchingUpError);
    await deliver();
    await done(outside());
    // The walk brings the other place's time home. Answering its dispatch
    // must run the work due at home before installing the player.
    // One tick beyond the deadline puts even a birth-time step strictly in the past.
    const due = (await owner.reader.clockOwner(played.scopeOf(room(0))))!.nextDueAt! + 1n;
    await owner.advanceBy(played.scopeOf(room(2)), { throughMs: due });
    await move(2, "home", "back");
    const { scope, message } = (await messages("home"))[0]!;
    const say = () => live.submit(room(0), "again", "visitor.say", { text: "Home again" });
    expect(message.at).toBe(due);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const journal = PostgreSqlWorldCommandJournal.prototype;
    const execute = journal.executeWorldCommand;
    const gate = vi.spyOn(journal, "executeWorldCommand").mockImplementation(async function (
      this: PostgreSqlWorldCommandJournal,
      ...args
    ) {
      if (args[0].command.type !== "world.advance" || args[0].route?.spaceId !== scope.spaceId)
        return execute.apply(this, args);
      started.resolve();
      await resume.promise;
      return execute.apply(this, args);
    });
    const arrival = played.answer(scope, message);
    try {
      await Promise.race([
        started.promise,
        arrival.then(() => {
          throw new Error("No due step");
        }),
      ]);
      await expect(say()).rejects.toBeInstanceOf(WorldCatchingUpError);
      expect(
        await sql("SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='again'"),
      ).toBe("0");
    } finally {
      resume.resolve();
      gate.mockRestore();
      await arrival;
    }
    await done(say());
  });
});

it("takes a player with all they carry to another place, once, and back", async () => {
  await play(walking, async (played) => {
    const { answer, deliver, events, messages, sql, where } = played;
    await using live = await liveRuntime(played);
    let acts = 0;
    const act = async (index: number, type: string, fields: object) =>
      (
        await live.submit(
          room(index),
          `act-${++acts}`,
          `visitor.${type}`,
          fields,
          await played.revisionOf(index),
        )
      ).value;
    const did = async (...asked: Parameters<typeof act>) => {
      const value = await act(...asked);
      expect(value.status, inspect(value)).toBe("committed");
      return value;
    };
    const looks = async (index: number) =>
      (await live.ask("visitors/state", room(index), {}))[0] === 200;
    const there = { refusal: { code: "other-place" } };
    await live.join(room(0), "house", guest);
    await did(0, "join", {});
    const pickup = { action: { kind: "pickup", objectId: coin(0) } };
    await did(0, "mobility", pickup);
    await did(0, "move", { exit: "on" });
    expect(await act(0, "move", { exit: "on" })).toMatchObject(there);

    await live.join(room(2), "garden", guest);
    expect(await act(2, "move", { exit: "back" })).toMatchObject(there);
    const left = await did(0, "move", { exit: "on" });
    expect(left).toMatchObject({ crossing: { spaceId: room(2) } });
    // On the way they are in neither place, and do not come into the world a second time.
    expect((await where())[coin(0)]).toBeUndefined();
    expect([await looks(0), await looks(2)]).toEqual([false, false]);
    const again = { refusal: { code: "already-here" } };
    expect(await act(0, "join", {})).toMatchObject(again);

    const [arrival] = await messages(`act-${acts - 1}`);
    const first = await answer(arrival!.scope, arrival!.message);
    expect(await answer(arrival!.scope, arrival!.message)).toEqual(first);
    await deliver();
    expect((await where())[coin(0)]).toBe(room(2));
    expect([await looks(0), await looks(2)]).toEqual([false, true]);
    expect(await act(0, "join", {})).toMatchObject(again);
    expect(await act(0, "say", { text: "Hello." })).toMatchObject({ status: "refused" });
    // It is in their hands there, to put down and to take again.
    const drop = { action: { kind: "drop", objectId: coin(0) } };
    await did(2, "mobility", drop);
    await did(2, "mobility", pickup);

    // A place that cannot hold them sends them back to where they stood.
    limits.things = 5;
    await did(2, "move", { exit: "back" });
    await deliver();
    limits.things = Number.POSITIVE_INFINITY;
    expect([(await where())[coin(0)], await looks(2)]).toEqual([room(2), true]);
    await did(2, "move", { exit: "back" });
    await deliver();
    expect([(await where())[coin(0)], await looks(0)]).toEqual([room(0), true]);
    await did(0, "mobility", drop);

    const crossed = await events();
    expect(crossed.map(({ place, type }) => [place, type])).toEqual([
      [room(0), "place.departed"],
      [room(0), "place.refused"],
      [room(0), "place.arrived"],
      [room(2), "place.arrived"],
      [room(2), "place.departed"],
      [room(2), "place.returned"],
      [room(2), "place.departed"],
    ]);
    // Their coming in is because of the arrival, which is because of the departure.
    const ways = await sql(`SELECT json_agg(json_build_array(payload->>'crossing', causation_id)
        ORDER BY journal_position) FROM clockgrove.events WHERE payload ? 'crossing'`);
    expect(JSON.parse(ways)).toEqual([
      ["departs", null],
      ["arrives", crossed[3]!.id],
      ["departs", null],
      ["returns", crossed[5]!.id],
      ["departs", null],
      ["arrives", crossed[2]!.id],
    ]);

    // Out of the world by the garden, they come back in by the house as they were when they left.
    await did(0, "move", { exit: "on" });
    await deliver();
    await did(2, "leave", {});
    await did(0, "join", {});
    const [was, is] = JSON.parse(
      await sql(`SELECT json_agg(field->1 ORDER BY partition_id DESC)
        FROM clockgrove.partition_state_rows, jsonb_array_elements(value->1) field
        WHERE collection = 'visitor' AND field->>0 = 'needs'`),
    ).map((needs: never) => decodeCanonicalNode(needs));
    expect(is).toEqual(was);
    // That is because of how they left, which is read first and is the answer to why.
    const [out, joined] = [`act-${acts - 1}`, `act-${acts}`];
    const back = await inspectEvent(
      played.provisioned.authorization,
      decodeOpaqueId(`${joined}:event:0`, "EventId"),
      {
        transactions: new PostgreSqlPersistenceTransactionPort(played.client),
        events: played.reader,
      },
      { scope: played.scopeOf(room(0)) },
    );
    expect(back.event.causationId).toBe(`${out}:event:0`);
    expect(back.parentEvents).toMatchObject([{ commandId: out }]);
    const order = readingOrder(await played.records()).map(({ commandId }) => commandId as string);
    expect(order.indexOf(out)).toBeLessThan(order.indexOf(joined));

    await did(0, "move", { exit: "on" });
    // Nobody goes where they could then do nothing, for want of leave to see what is public there.
    const ceiling = (category: string) =>
      sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling = jsonb_set(privacy_ceiling,
          '{allowedCategories,0}', '"${category}"') WHERE space_id = '${room(2)}'`);
    await ceiling("conversation");
    expect(await act(0, "move", { exit: "on" })).toMatchObject(there);
    await ceiling("public_scene");
    await did(0, "move", { exit: "on" });
    // Whoever loses their membership on the way there goes back, to act where they still may: also
    // when the message had been read by then.
    const [last] = await messages(`act-${acts}`);
    await sql(
      `UPDATE clockgrove.world_memberships SET revoked_at = now() WHERE space_id = '${room(2)}'`,
    );
    await answer(last!.scope, last!.message);
    await deliver();
    const turned = (await events("place.returned")).at(0)!;
    expect(turned).toMatchObject({ place: room(0), payload: { check: "place.no-membership" } });
    expect(await looks(0)).toBe(true);

    const read = await played.records();
    for (const [mismatches] of await played.replay(read)) expect(mismatches).toEqual([]);
    const ids = readingOrder(read).map(({ eventId }) => eventId);
    expect(readingOrder([...read].reverse()).map(({ eventId }) => eventId)).toEqual(ids);
  });
}, 60_000);

it("lets a player into another place by a way that asks for a thing only with it in hand", async () => {
  const { visitors } = walking;
  const spaces = visitors.spaces.map((space, index) => ({
    ...space,
    exits: space.exits.map((exit) => ({
      ...exit,
      ...(index === 1 &&
        exit.name === "on" && {
          requires: { entityId: coin(0), state: "held", reason: "The gate takes a coin." },
        }),
    })),
  }));
  await play({ ...walking, visitors: { ...visitors, spaces } }, async (played) => {
    const { deliver, events, where } = played;
    await using live = await liveRuntime(played);
    let acts = 0;
    const act = async (type: string, fields: object) => {
      const [key, revision] = [`act-${++acts}`, await played.revisionOf(0)];
      return live.submit(room(0), key, `visitor.${type}`, fields, revision);
    };
    for (const index of [0, 2]) await live.join(room(index), `member-${index}`, guest);
    await done(act("join", {}));
    await done(act("move", { exit: "on" }));
    expect((await act("move", { exit: "on" })).value).toMatchObject({
      refusal: { code: "state-condition", reason: "The gate takes a coin." },
    });
    expect(await events()).toEqual([]);
    await done(act("move", { exit: "back" }));
    await done(act("mobility", { action: { kind: "pickup", objectId: coin(0) } }));
    await done(act("move", { exit: "on" }));
    const { value } = await act("move", { exit: "on" });
    expect(value).toMatchObject({ status: "committed", crossing: { spaceId: room(2) } });
    await deliver();
    expect((await where())[coin(0)]).toBe(room(2));
    for (const [mismatches] of await played.replay(await played.records()))
      expect(mismatches).toEqual([]);
  });
}, 60_000);

it("turns a player back whose membership there is gone, though one elsewhere has the same names", async () => {
  await play(walking, async (played) => {
    const { deliver, events, sql, where } = played;
    await using live = await liveRuntime(played);
    let acts = 0;
    const act = async (type: string, fields: object) => {
      const [key, revision] = [`act-${++acts}`, await played.revisionOf(0)];
      await done(live.submit(room(0), key, `visitor.${type}`, fields, revision));
    };
    // One membership ID and one persona, in two rooms.
    for (const index of [0, 2]) await live.join(room(index), "same", guest);
    await act("join", {});
    await act("mobility", { action: { kind: "pickup", objectId: coin(0) } });
    for (const _way of [1, 2]) await act("move", { exit: "on" });
    expect((await where())[coin(0)]).toBeUndefined();
    await sql(
      `UPDATE clockgrove.world_memberships SET revoked_at = now() WHERE space_id = '${room(2)}'`,
    );
    await deliver();
    expect(await events("place.returned")).toMatchObject([
      { place: room(0), payload: { check: "place.no-membership" } },
    ]);
    expect((await where())[coin(0)]).toBe(room(0));
    // They stand in the room they left by, and the coin is still in their hands.
    const bodies = await sql(`SELECT json_agg(field->1) FROM clockgrove.partition_state_rows,
      jsonb_array_elements(value->1) field WHERE collection = 'visitor' AND field->>0 = 'spaceId'`);
    expect(JSON.parse(bodies)).toEqual([["string", room(1)]]);
    await act("mobility", { action: { kind: "drop", objectId: coin(0) } });
    for (const [mismatches] of await played.replay(await played.records()))
      expect(mismatches).toEqual([]);
  });
}, 60_000);

it.each([false, true])(
  "takes a private world back from the place a player walked to, with who came there since (already home at undo point: %s)",
  undoAcrossPlaces,
  60_000,
);

async function undoAcrossPlaces(alreadyHome: boolean) {
  const visitors = {
    ...walking.visitors,
    maximumPlayers: 2,
    games: [
      {
        id: "garden",
        name: "Garden",
        about: "Visit the garden.",
        players: { min: 1, max: 1 },
        start: { on: "players" },
        score: {
          name: "Visits",
          points: [
            { id: "visited", worth: 2, when: { is: "player-in", space: room(2) } },
            { id: "hint", worth: 1, undo: "kept", when: { is: "player-in", space: room(2) } },
          ],
        },
        endings: [
          {
            id: "home",
            name: "Home",
            how: "Go home.",
            says: "Home!",
            when: { is: "player-in", space: room(0) },
            result: "win",
          },
        ],
      },
    ],
    entities: [...walking.visitors.entities, { id: coin(2), name: "coin", description: "A coin." }],
  };
  await play({ ...walking, visitors }, async (played) => {
    const { deliver, provisioned, scopeOf, sql, where } = played;
    await using live = await liveRuntime(played);
    const { tenantId, worldId } = scopeOf(room(0));
    const me: string = provisioned.authorization.principalId;
    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
        VALUES ('${tenantId}', '${worldId}', '${me}', false);
      INSERT INTO clockgrove.tenant_principals VALUES ('${tenantId}', 'other')`);
    for (const index of [0, 2]) {
      await live.join(room(index), `me-${index}`, guest);
      await live.join(room(index), `other-${index}`, guest, "other");
    }
    const act = async (who: string, index: number, key: string, type: string, fields: object) => {
      const moves = ["mobility", "move"].includes(type);
      const revision = moves ? await played.revisionOf(index) : undefined;
      return live.submit(room(index), key, `visitor.${type}`, fields, revision, who);
    };
    for (const who of [me, "other"]) {
      await done(act(who, 0, `${who}-join`, "join", {}));
      await done(act(who, 0, `${who}-up`, "move", { exit: "on" }));
    }
    const undo = { action: { kind: "undo" } };
    await done(act(me, 0, "first-walk", "move", { exit: "on" }));
    await deliver();
    // Room 1 is inside the house. The membership for it is the one of room 0.
    expect((await act(me, 2, "back-inside", "commons", undo)).value).toMatchObject({
      status: "committed",
      visitorSpaceId: room(1),
      undone: { acts: 1, players: ["me-2-persona"], spaceId: room(0) },
    });
    await done(act(me, 0, "me-out", "move", { exit: "on" }));
    await deliver();
    // The other player is on the way when the act is given that is taken back, and acts once there.
    await done(act("other", 0, "other-out", "move", { exit: "on" }));
    const pickup = { action: { kind: "pickup", objectId: coin(2) } };
    await done(act(me, 2, "take", "mobility", pickup));
    await deliver();
    await done(act("other", 2, "hello", "say", { text: "Hello." }));
    expect((await act(me, 2, "undo", "commons", undo)).value).toMatchObject({
      refusal: { code: "agreement-needed", waiting: ["other-2-persona"] },
    });
    // They agree from where they stand, though the world it goes back to has them on the way.
    const agree = { action: { kind: "undo-agree", undoId: "undo" } };
    await done(act("other", 2, "yes", "commons", agree));
    const standing = () =>
      sql(`SELECT string_agg(regexp_replace(partition_id, '^.*:', ''), ' ' ORDER BY partition_id)
        FROM clockgrove.partition_state_rows, jsonb_array_elements(value->1) field
        WHERE collection = 'visitor' AND field->>0 = 'spaceId' AND field#>>'{1,0}' = 'string'`);
    expect(await standing()).toBe(room(2));
    await deliver();
    expect(await standing()).toBe(`${room(2)} ${room(2)}`);
    const arrivals = `SELECT count(*) FROM clockgrove.events WHERE payload->>'crossing' = 'arrives'`;
    expect(await sql(arrivals)).toBe("2");
    // The coin lies where it lay, to be taken again.
    await done(act("other", 2, "take-too", "mobility", pickup));
    await done(act("other", 2, "back", "move", { exit: "back" }));
    await deliver();
    expect((await where())[coin(2)]).toBe(room(0));
    const back = (await act("other", 0, "undo-there", "commons", undo)).value;
    expect(back).toMatchObject({
      status: "committed",
      visitorSpaceId: room(2),
      undone: { acts: 1, players: ["other-0-persona"], spaceId: room(2) },
    });
    expect(await standing()).toBe(`${room(2)} ${room(2)}`);
    expect((await where())[coin(2)]).toBe(room(2));
    const returned = back.status === "committed" && back.undone?.spaceId;
    if (!returned) throw new Error("missing room after undo");
    await done(
      live.submit(
        returned,
        "put-down",
        "visitor.mobility",
        {
          action: { kind: "drop", objectId: coin(2) },
        },
        await played.revisionOf(2),
        "other",
      ),
    );
    const walkOut = async (key: string) => {
      await done(act("other", 0, key, "move", { exit: "on" }));
      await deliver();
    };
    if (alreadyHome) {
      await done(act("other", 2, "early-home", "move", { exit: "back" }));
      await deliver();
    }
    await done(act(me, 2, "before", "say", { text: "Before." }));
    if (alreadyHome) await walkOut("visit");
    const start = { action: { kind: "game-start", game: "garden" } };
    await done(act("other", 2, "start", "commons", start));
    await done(act("other", 2, "again", "mobility", pickup));
    await done(act("other", 2, "home", "move", { exit: "back" }));
    await deliver();
    await done(act("other", 0, "after", "say", { text: "After." }));
    const points = () =>
      sql(`SELECT string_agg(payload#>>'{fact,points}', ',' ORDER BY partition_sequence)
      FROM clockgrove.events WHERE payload#>>'{fact,action}' = 'game-points'`);
    expect(await points()).toBe("visited,hint");
    expect((await act(me, 2, "ask", "commons", undo)).value).toMatchObject({
      refusal: { code: "agreement-needed", waiting: ["other-2-persona"] },
    });
    const { timelineId } = scopeOf(room(0));
    const asked = await sql(`SET app.tenant_id = '${tenantId}'; SET app.principal_id = 'other';
      SELECT concat_ws(' ', undo_id, asked_by, needs_you)
        FROM clockgrove.asked_undo('${worldId}', '${timelineId}', '${room(0)}')`);
    expect(asked.split("\n").at(-1)).toBe("ask me-0-persona t");
    const yes = { action: { kind: "undo-agree", undoId: "ask" } };
    expect((await act(me, 2, "repeat", "commons", yes)).value).toMatchObject({
      refusal: {
        code: "agreement-needed",
        reason:
          "Everyone whose play would change must agree before the act can be taken back. Silence is not agreement.",
      },
    });
    const agreed = (await act("other", 0, "agree", "commons", yes)).value;
    expect(agreed).toMatchObject({
      status: "committed",
      // They earned both points in the other room: one goes back, and one stays theirs.
      scoreChanges: [{ act: "undo", commandId: "agree", worth: -2, says: "Visits" }],
      undone: {
        players: ["other-0-persona", "me-0-persona"],
        kept: ["1 on Visits"],
        ...(alreadyHome ? {} : { spaceId: room(2) }),
      },
    });
    await deliver();
    expect(await points()).toBe("");
    if (alreadyHome) {
      expect(await standing()).toBe(`${room(0)} ${room(2)}`);
      await walkOut("revisit");
    }
    expect(await standing()).toBe(`${room(2)} ${room(2)}`);
    expect(
      await sql(
        `SELECT count(*) FROM clockgrove.partition_state_rows WHERE collection='thing' AND row_key='${coin(2)}'`,
      ),
    ).toBe("1");
    await done(act("other", 2, "restored", "mobility", pickup));
    await done(act("other", 2, "restart", "commons", start));
    expect(await points()).toBe("visited");
    for (const [mismatches] of await played.replay(await played.records()))
      expect(mismatches).toEqual([]);
  });
}

it("takes a player out of the world wherever they walked to, and what they gave goes with who has it", async () => {
  await play(walking, async (played) => {
    const { deliver, provisioned, scopeOf, sql, where } = played;
    await using live = await liveRuntime(played);
    const { tenantId, worldId } = scopeOf(room(0));
    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
        VALUES ('${tenantId}', '${worldId}', '${provisioned.authorization.principalId}', false);
      INSERT INTO clockgrove.tenant_principals VALUES ('${tenantId}', 'other')`);
    for (const index of [0, 2]) {
      await live.join(room(index), `keeper-${index}`, guest);
      await live.join(room(index), `other-${index}`, guest, "other");
    }
    let acts = 0;
    const act = async (index: number, type: string, fields: object) => {
      const key = `act-${++acts}`;
      const revision = type === "mobility" ? await played.revisionOf(index) : undefined;
      await done(live.submit(room(index), key, `visitor.${type}`, fields, revision, "other"));
      await deliver();
    };
    const recipient = { kind: "character", objectId: traveller(0) };
    await act(0, "join", {});
    await act(0, "mobility", { action: { kind: "pickup", objectId: coin(0) } });
    await act(0, "mobility", { action: { kind: "give", objectId: coin(0), recipient } });
    // What a character holds goes nowhere without them.
    const alone = { ...depart(0, 2), objectId: coin(0) };
    const refused = (await played.act(0, "alone", "place.depart", alone)).value;
    expect(refused).toMatchObject({ status: "refused" });
    expect((await where())[coin(0)]).toBe(room(0));
    await done(played.act(0, "sent", "place.depart", depart(0, 2)));
    await deliver();
    expect((await where())[coin(0)]).toBe(room(2));

    await act(0, "move", { exit: "on" });
    // Their needs run on the clock meanwhile, which each place keeps by itself.
    await done(played.clock(0, "run", { type: "ResumeWorld" }));
    await deliver();
    await live.ask("visitors/state", room(0), {});
    await act(0, "move", { exit: "on" });
    // The world has room for no more, wherever they are.
    const full = { refusal: { code: "world-full" } };
    expect((await live.submit(room(0), "full", "visitor.join", {})).value).toMatchObject(full);
    const [status] = await live.ask("private-worlds/remove", room(0), {
      personId: "other-0-persona",
    });
    const bodies = await sql(`SELECT count(*) FROM clockgrove.partition_state_rows
      WHERE collection = 'visitor' AND value::text LIKE '%"spaceId",["string"%'`);
    const members = await sql(`SELECT count(*) FROM clockgrove.world_memberships
      WHERE principal_id = 'other' AND revoked_at IS NULL`);
    expect([status, bodies, members]).toEqual([200, "0", "0"]);
    await done(played.clock(0, "stop", { type: "PauseWorld" }));
    await deliver();
    for (const [mismatches] of await played.replay(await played.records()))
      expect(mismatches).toEqual([]);
  });
}, 60_000);

it("removes whom the keeper names, though another goes by their persona where they stand", async () => {
  const visitors = { ...walking.visitors, entrySpaceId: room(1) };
  await play({ ...walking, visitors }, async (played) => {
    const { provisioned, scopeOf, sql } = played;
    await using live = await liveRuntime(played);
    const { tenantId, worldId } = scopeOf(room(0));
    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
        VALUES ('${tenantId}', '${worldId}', '${provisioned.authorization.principalId}', false);
      INSERT INTO clockgrove.tenant_principals
        VALUES ('${tenantId}', 'other'), ('${tenantId}', 'third')`);
    for (const index of [0, 1, 2]) await live.join(room(index), `keeper-${index}`, guest);
    await live.join(room(1), "other-1", guest, "other");
    await live.join(room(2), "other-2", guest, "other");
    await live.join(room(0), "third-0", guest, "third");
    await sql(`UPDATE clockgrove.world_memberships SET persona_id = 'other-1-persona'
      WHERE principal_id = 'third'`);
    await done(live.submit(room(1), "in", "visitor.join", {}, undefined, "other"));
    const [status] = await live.ask("private-worlds/remove", room(2), {
      personId: "other-2-persona",
    });
    const members = await sql(`SELECT json_agg(DISTINCT principal_id) FROM
      clockgrove.world_memberships WHERE principal_id IN ('other', 'third') AND revoked_at IS NULL`);
    expect([status, JSON.parse(members)]).toEqual([200, ["third"]]);
  });
}, 60_000);

it("removes a player by the entry they came in by, though a room elsewhere has the same names", async () => {
  const { spaces: _, ...visitors } = walking.visitors;
  // The first place is the least room and the entry; a room between them is another place. The runtime
  // keeps where a room is run for as long as it lives, so these are rooms no other test divides.
  const change = (places: Declared) => [
    { ...places[0]!, spaces: [room(0), room(4)] },
    ...places.slice(1, 4),
  ];
  await play(
    { places: 5, change, visitors: { ...visitors, entrySpaceId: room(4) } },
    async (played) => {
      const { provisioned, scopeOf, sql } = played;
      await using live = await liveRuntime(played);
      const { tenantId, worldId } = scopeOf(room(0));
      await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
        VALUES ('${tenantId}', '${worldId}', '${provisioned.authorization.principalId}', false);
      INSERT INTO clockgrove.tenant_principals VALUES ('${tenantId}', 'other')`);
      for (const index of [3, 4]) {
        await live.join(room(index), `keeper-${index}`, guest);
        await live.join(room(index), "other", guest, "other");
      }
      await done(live.submit(room(4), "in", "visitor.join", {}, undefined, "other"));
      const [status] = await live.ask("private-worlds/remove", room(3), {
        personId: "other-persona",
      });
      const members = await sql(`SELECT count(*) FROM clockgrove.world_memberships
      WHERE principal_id = 'other' AND revoked_at IS NULL`);
      expect([status, members]).toEqual([200, "0"]);
    },
  );
}, 60_000);

it("asks an owner's yes in every place once two players have been in the world", async () => {
  const { maximumPlayers: _, ...visitors } = walking.visitors;
  const entities = [...visitors.entities, { id: coin(2), name: "coin", description: "A coin." }];
  const owner = { kind: "character", objectId: traveller(2) };
  const ownership = { schemaVersion: 1, belongings: [{ objectId: coin(2), owner }] };
  const options = { ...walking, ownership, visitors: { ...visitors, entities } };
  await play(options, async (played) => {
    await using live = await liveRuntime(played);
    await played.sql(`INSERT INTO clockgrove.tenant_principals
      VALUES ('${played.scopeOf(room(0)).tenantId}', 'other')`);
    for (const index of [0, 2]) await live.join(room(index), `room-${index}`, guest);
    await live.join(room(0), "other", guest, "other");
    let acts = 0;
    const act = async (index: number, type: string, fields: object) =>
      live.submit(
        room(index),
        `act-${++acts}`,
        `visitor.${type}`,
        fields,
        await played.revisionOf(index),
      );
    await done(act(0, "join", {}));
    for (const _way of [1, 2]) await done(act(0, "move", { exit: "on" }));
    await played.deliver();
    // One player alone is asked nothing, and is once another has come in, wherever that one stands.
    const take = (kind: string) => act(2, "mobility", { action: { kind, objectId: coin(2) } });
    await done(take("pickup"));
    await done(take("drop"));
    await done(live.submit(room(0), "second", "visitor.join", {}, undefined, "other"));
    expect((await take("pickup")).value).toMatchObject({ refusal: { code: "not-yours" } });
  });
}, 60_000);

it("settles a sealed round in its own place, whose orders lead into no other", async () => {
  const spaces = [0, 1, 2].map((index) => ({
    ...{ id: room(index), name: `Room ${index}`, description: "A bare room." },
    exits: index < 2 ? [{ name: "on", to: room(index + 1) }] : [],
  }));
  const entities = [{ id: coin(0), name: "coin", description: "A coin." }];
  const games = [roundsGame(coin(0), { orders: { most: 2, kinds: ["move"] } })];
  const visitors = { spaces, entities, games };
  await play({ places: 3, change: sharing, visitors }, async (played) => {
    const { client, owner, provisioned, scopeOf, sql } = played;
    await using live = await liveRuntime(played);
    await live.join(room(0), "room-0", ["runtime:world-command"]);
    await done(played.clock(0, "run", { type: "ResumeWorld" }));
    await done(live.submit(room(0), "join", "visitor.join", {}));
    const scope = scopeOf(room(0));
    const generation = await owner.clockOwnerGeneration(scope);
    // Any place's owner learns of the round, so the whole world may rest while it waits.
    const waiting = await owner.reader.openGames(provisioned.authorization, scopeOf(room(2)));
    expect(waiting).toMatchObject([{ turn: { round: 1, waits: true } }]);
    const on = { type: "visitor.move", payload: { exit: "on" } };
    const action = { kind: "game-orders", gameId: "game-1", round: 1, orders: [on, on] };
    await done(live.submit(room(0), "orders", "visitor.commons", { action }));
    const due = await owner.reader.clockOwner(scope, generation, undefined, undefined, true);
    await done(owner.expireGames(scope, due!, generation));
    const told = await sql(`SELECT payload #> '{told,outcomes}' FROM clockgrove.events
      WHERE payload ->> 'action' = 'round-told'`);
    const why = expect.stringMatching(/leads out of this place/u);
    expect(JSON.parse(told)).toMatchObject([{ result: "done" }, { result: "refused", why }]);
    await expectHistoryReplayInert({ scope, sql, withSqlClient: (read) => read(client) });
  });
}, 60_000);

/** What makes a thing of this name in a room. */
const thing = (index: number, objectId: string) => {
  const pose = { frameId: room(index), frameVersion: 1, coordinates: [100n, 100n] };
  const spatial = { spaceId: room(index), pose };
  return { object: { objectId, archetypeId: "places.thing-kind@1", spatial } };
};
const taken = { status: "refused", refusal: { check: "place.name-taken" } };

it("sends nobody the pack keeps in their room, and makes nothing by a name taken in any place", async () => {
  const allowed = {
    ...{ policyId: "places.mobility", policyVersion: "1", rules: { crossSpace: "allow" } },
    ...{ scopeType: "world", scopeId: "clockgrove.places-world" },
  };
  const archetypes = [{ id: "places.traveller-kind", mobility: "space" }];
  const mobility = { archetypes, acceptsGifts: [], bindings: [allowed] };
  await play({ places: 3, change: sharing, visitors: { mobility } }, async (played) => {
    const { act, deliver, sql, where } = played;
    await using live = await liveRuntime(played);
    for (const index of [0, 2])
      await live.join(room(index), `room-${index}`, ["runtime:world-command"]);
    const make = async (index: number, key: string, objectId: string) => {
      const revision = await played.revisionOf(index);
      return live.submit(room(index), key, "object.create", thing(index, objectId), revision);
    };
    const kept = { status: "refused", refusal: { path: "payload.toSpaceId" } };
    expect((await act(0, "kept", "place.depart", depart(0, 2))).value).toMatchObject(kept);
    await done(act(0, "sent", "place.depart", { ...depart(0, 2), objectId: coin(0) }));
    expect((await make(0, "coin", coin(0))).value).toMatchObject(taken);

    // Whoever stands in another place is told of to nobody here who tries their name.
    const known = () =>
      sql(`SELECT json_agg(json_build_array(node_kind, edge_type, to_node, valid_to) ORDER BY edge_id)
        FROM clockgrove.graph_nodes JOIN clockgrove.graph_edges
          USING (tenant_id, world_id, timeline_id)
        WHERE node_id = '${traveller(2)}' AND from_node = node_id`);
    const before = await known();
    expect((await make(0, "traveller", traveller(2))).value).toMatchObject(taken);
    expect(await known()).toBe(before);

    // Of two made at once by one name in two places, one is; and none by it after that.
    const made = await Promise.all([0, 2].map((index) => make(index, `cup-${index}`, "cup")));
    const outcomes = made.map(({ value }) => value.status).sort();
    expect(outcomes, inspect(made, { depth: 9 })).toEqual(["committed", "refused"]);
    expect((await make(0, "cup-again", "cup")).value).toMatchObject({ status: "refused" });
    await deliver();
    expect((await where())[coin(0)]).toBe(room(2));

    // What the engine makes is in no graph, so no command may give a name of the engine's own forms.
    const { state } = played.world.birth;
    const own = [madeAmountId(state, "coin"), broughtObjectId("photo"), `${coin(1)}.heap`];
    own.push(lifecycleChildId(traveller(1) as ObjectId, 1), `${satchel(1)}.broken-2.piece-1`);
    for (const id of [...own, "source:letter"])
      expect((await make(0, `own-${id}`, id)).value, id).toMatchObject(taken);

    // Were a write to give the name to another kind of thing all the same, the graph would refuse it,
    // whether or not its writer may read what has the name.
    const scope = played.scopeOf(room(0));
    const { tenantId, worldId, timelineId } = scope;
    const [{ id: eventId }] = (await played.events()) as [Recorded];
    await sql(`INSERT INTO clockgrove.graph_nodes (tenant_id, world_id, timeline_id, node_id, node_kind,
        first_event_id, access_class, principal_id)
      VALUES ('${tenantId}', '${worldId}', '${timelineId}', 'source:letter', 'source', '${eventId}',
        'operator_evidence', 'system:world:${worldId}')`);
    const graph = new PostgreSqlWorldGraphStore(played.client);
    for (const nodeId of [traveller(2), "source:letter"])
      await expect(
        graph.project(scope, { nodes: [{ nodeId, kind: "object", eventId }], ops: [] }),
      ).rejects.toMatchObject({ code: "CG006" });
    expect(await known()).toBe(before);
  });
}, 60_000);

it("records a redelivered clock message once after the work due across chunks", async () => {
  await play({ places: 2, quietTown: true }, async (played) => {
    const { owner, scopeOf, clock, messages, events, deliver } = played;
    const source = scopeOf(room(0));
    const due = (await owner.reader.clockOwner(source))!.nextDueAt!;
    const throughMs = due + 1n;
    while (!(await owner.advanceBy(source, { throughMs })).complete) {}
    await done(clock(0, "run", { type: "ResumeWorld" }));
    const { scope, message } = (await messages("run"))[0]!;
    // A committed step took 600 ms. Another of the same length would cross 1 s.
    let elapsed = 0;
    const destination = placeOwners(played.client, played.provisioned, played.sql, async () => {
      elapsed += 600;
    });
    const timer = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      await expect(destination.answer(scope, message)).rejects.toBeInstanceOf(WorldCatchingUpError);
    } finally {
      timer.mockRestore();
    }
    const recorded = async () =>
      (await events("routine.selected|time.advanced|ClockPolicyChanged"))
        .filter(({ place }) => place === room(1))
        .map(({ type }) => type);
    expect((await owner.reader.clockOwner(scope))!.simulationTime).toBe(due);
    expect(await recorded()).toEqual(["routine.selected"]);
    await deliver();
    await played.answer(scope, message);
    expect(await recorded()).toEqual(["routine.selected", "time.advanced", "ClockPolicyChanged"]);
  });
});

it("records the world's clock and weather in every place, once and in order", async () => {
  await play({ places: 3 }, async (played) => {
    const { act, clock, deliver, events, messages } = played;
    const elsewhere = { status: "refused", refusal: { check: "place.world-input" } };
    const rain = { schemaVersion: 2, rainIntensity: 7_000 };
    expect((await act(1, "own-rain", "world.weather.set", rain)).value).toMatchObject(elsewhere);
    expect((await clock(1, "own-clock", { type: "ResumeWorld" })).value).toMatchObject(elsewhere);

    await done(act(0, "rain", "world.weather.set", rain));
    await done(clock(0, "run", { type: "ResumeWorld" }));
    await done(act(0, "dry", "world.weather.set", { ...rain, rainIntensity: 0 }));
    // The last input is delivered first: what came before it is recorded before it all the same.
    for (const { scope, message } of await messages("dry")) await played.answer(scope, message);
    await deliver();
    const inputs = await events("ClockPolicyChanged|weather.changed");
    const at = (index: number) => inputs.filter(({ place }) => place === room(index));
    expect(at(0).map(({ id }) => id.split(":")[0])).toEqual(["rain", "run", "dry"]);
    for (const index of [1, 2])
      expect(at(index).map(({ type, cause }) => [type, cause])).toEqual(
        at(0).map(({ type, id }) => [type, id]),
      );
    expect(
      await played.sql("SELECT count(DISTINCT clock_policy) FROM clockgrove.partition_states"),
    ).toBe("1");

    // A place that was away for longer than one read takes all it missed, the oldest first.
    for (let turn = 0; turn < 70; turn += 1) {
      const rainIntensity = turn % 2 ? 0 : 7_000;
      await done(act(0, `turn-${turn}`, "world.weather.set", { ...rain, rainIntensity }));
    }
    for (const { scope, message } of await messages("turn-69")) await played.answer(scope, message);
    await deliver();
    const all = await events("weather.changed");
    const missed = (index: number) =>
      all.flatMap(({ place, id, cause }) => (place === room(index) ? [cause ?? id] : []));
    expect(missed(0)).toHaveLength(72);
    expect(missed(1)).toEqual(missed(0));
    expect(missed(2)).toEqual(missed(0));

    // A place that cannot keep up slows itself, and is still paused with the world.
    const slow = played.scopeOf(room(1));
    const own = async () => (await played.owner.reader.clockOwner(slow))!;
    const facts = await own();
    const speed = { speedPercent: 50, placeTime: facts.simulationTime };
    const generation = await played.owner.clockOwnerGeneration(slow);
    await done(played.owner.setPlaceSpeed(slow, facts, speed, generation));
    await deliver();
    await done(clock(0, "stop", { type: "PauseWorld" }));
    await deliver();
    expect((await own()).policy).toMatchObject({ running: false, pace: { speedPercent: 50 } });
    const clocks = (await events("ClockPolicyChanged")).map(({ place }) => place);
    expect(clocks.filter((place) => place === room(1))).toHaveLength(3);
    expect(clocks.filter((place) => place === room(2))).toHaveLength(2);
    expect(
      await played.sql(`SELECT count(DISTINCT clock_policy) FROM clockgrove.partition_states
        WHERE partition_id <> '${played.partitionOf(1)}'`),
    ).toBe("1");

    // A game that ends in the last place stops the world by way of the first, which tells the others.
    await done(clock(0, "again", { type: "ResumeWorld" }));
    await deliver();
    const policies = async () => {
      const read = [];
      for (const index of [0, 1, 2])
        read.push((await played.owner.reader.clockOwner(played.scopeOf(room(index))))!);
      return read;
    };
    const before = await policies();
    expect(before.map(({ policy }) => policy.running)).toEqual([true, true, true]);
    const ended = (await events("ClockPolicyChanged")).filter(({ place }) => place === room(2));
    const eventId = decodeOpaqueId(ended.at(-1)!.id, "EventId");
    // Stands in for the event a game's end records in its own place.
    const [stop] = placeMessages(played.world.behavior.policy.places!, {
      eventId,
      commandId: decodeOpaqueId("game-over", "CommandId"),
      rootActionId: decodeOpaqueId("game-over", "ActionId"),
      type: "ClockPolicyChanged",
      spaceId: room(2),
      simulationTime: before[2]!.simulationTime,
      payload: {
        reason: "PauseWorld",
        clockPolicy: encodeCanonicalNode({ ...before[2]!.policy, running: false }),
      },
    });
    await played.answer(played.scopeOf(room(0)), stop!);
    await deliver();
    expect((await policies()).map(({ policy }) => policy.running)).toEqual([false, false, false]);
    const stops = (await events("ClockPolicyChanged")).filter(
      ({ place }, index, all) => all[index + 1]?.place !== place,
    );
    expect(stops.map(({ place, cause }) => [place, cause])).toEqual([
      [room(0), eventId],
      [room(1), stops[0]!.id],
      [room(2), stops[0]!.id],
    ]);
  });
}, 60_000);

it("keeps each place's water its own and takes messages while players' needs run on the clock", async () => {
  const gauge = { levels: ["Dry.", "Wet.", "Deep."], level: 1, deepAt: 2, every: 1 };
  const waters = [1, 2].map((index) => ({ ...gauge, spaceId: room(index), driver: "rain" }));
  await play({ places: 3, visitors: { playerNeeds: {}, waters } }, async (played) => {
    const { act, clock, deliver, events, sql } = played;
    const bodies = async () =>
      JSON.parse(
        await sql(`SELECT json_object_agg(regexp_replace(partition_id, '^.*:', ''),
            regexp_count(document::text, 'deepAt')) FROM clockgrove.partition_states`),
      );
    expect(await bodies()).toEqual({ [room(0)]: 0, [room(1)]: 1, [room(2)]: 1 });
    await done(clock(0, "run", { type: "ResumeWorld" }));
    await deliver();
    // The clock never stands still for an answer, and each still gets recorded.
    await done(act(0, "leave", "place.depart", depart(0, 1)));
    await done(act(0, "rain", "world.weather.set", { schemaVersion: 2, rainIntensity: 7_000 }));
    await deliver();
    expect((await played.where())[traveller(0)]).toBe(room(1));
    const weather = await events("weather.changed");
    expect(weather.map(({ place }) => place)).toEqual([room(0), room(1), room(2)]);
    await done(clock(0, "stop", { type: "PauseWorld" }));
    await deliver();
    for (const [mismatches] of await played.replay(await played.records()))
      expect(mismatches).toEqual([]);
  });
}, 60_000);

it("lets news into a place only with someone who carries it", async () => {
  await play({ places: 2, perceive: true }, async (played) => {
    const { act, deliver, perceive, sql } = played;
    /** Who perceived what a command recorded. */
    const knows = async (command: string) => {
      await perceive();
      return (
        await sql(`SELECT DISTINCT p.actor_id FROM clockgrove.cognitive_events AS p
          JOIN clockgrove.events AS e ON e.tenant_id = p.tenant_id
            AND e.event_id = p.payload->>'sourceEventId'
          WHERE p.event_type = 'PerceptionRecorded' AND e.command_id LIKE '${command}'
          ORDER BY 1`)
      )
        .split("\n")
        .filter(Boolean);
    };
    const believes = async () =>
      Number(
        await sql(`SELECT count(*) FROM clockgrove.actor_beliefs
          WHERE actor_id = '${traveller(1)}' AND payload::text LIKE '%${coin(0)}%'`),
      );
    const put = { objectId: coin(0), containerId: satchel(0) };
    await done(act(0, "hide", "containment.put", put));
    await deliver();
    expect(await knows("hide")).toEqual([traveller(0)]);

    await done(act(0, "leave", "place.depart", depart(0, 1)));
    await deliver();
    expect(await knows("trusted:place:%")).toContain(traveller(1));
    expect(await believes()).toBe(0);
    const news = {
      recipientId: traveller(1),
      subjectId: coin(0),
      relation: "is-at",
      placeId: satchel(0),
    };
    await done(act(1, "tell", "social.tell", news, traveller(0)));
    expect(await knows("tell")).toEqual([traveller(1)]);
    expect(await believes()).toBeGreaterThan(0);
    // The coin itself is still where it was, in the place the news came from.
    expect((await played.where())[coin(0)]).toBe(room(0));
  });
}, 60_000);

it("replays each place by itself, reads them as one list and follows why across", async () => {
  await play({ places: 3 }, async (played) => {
    const { act, client, clock, deliver, records, scopeOf } = played;
    await pack(played, 1);
    await done(clock(0, "run", { type: "ResumeWorld" }));
    await done(act(1, "leave", "place.depart", depart(1, 2)));
    await deliver();
    await done(act(2, "onward", "place.depart", { ...depart(1, 0) }));
    await deliver();

    const read = await records();
    for (const [mismatches, applied] of await played.replay(read)) {
      expect(mismatches).toEqual([]);
      expect(applied).toBeGreaterThan(0);
    }

    const list = readingOrder(read);
    const ids = list.map(({ eventId }) => eventId as string);
    for (const record of read) {
      const own = new Set<string>(record.map(({ eventId }) => eventId));
      expect(ids.filter((id) => own.has(id))).toEqual([...own]);
    }
    for (const { eventId, causationId } of list)
      if (causationId !== undefined)
        expect(ids.indexOf(causationId)).toBeLessThan(ids.indexOf(eventId));
    expect(readingOrder([...read].reverse()).map(({ eventId }) => eventId)).toEqual(ids);

    // The graph is rebuilt in that order too, so the last place someone came to is where they are.
    const went: string[] = [];
    await rebuildWorldGraph(
      played.provisioned.authorization,
      {
        ...played.provisioned.partition.target,
        partitions: read.map(([first]) => ({ partitionId: first!.partitionId })),
      },
      {
        events: played.reader(),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
        store: {
          project: async (_scope, { ops }) => {
            for (const op of ops)
              if (op.op === "open" && op.from === traveller(1)) went.push(op.to);
            return ops.length;
          },
        },
      },
    );
    expect(went).toEqual([room(1), room(2), room(0)]);

    // Why is the coin here? Because of an arrival, of a departure in another place, and back again.
    const why = async (index: number, eventId: string) =>
      inspectEvent(
        played.provisioned.authorization,
        decodeOpaqueId(eventId, "EventId"),
        {
          transactions: new PostgreSqlPersistenceTransactionPort(client),
          events: played.reader,
        },
        { scope: scopeOf(room(index)) },
      );
    const arrival = (await played.events("place.arrived")).find(({ place }) => place === room(2))!;
    const arrived = await why(2, arrival.id);
    const departed = arrival.cause!;
    expect(arrived.event.causationId).toBe(departed);
    expect(arrived.parentEvents).toMatchObject([{ commandId: "leave" }]);
    const left = await why(1, departed);
    expect(left.childEvents).toMatchObject([{ eventIds: [arrival.id] }]);
  });
}, 60_000);
