// test-tier: 1
// test-seconds: 9
// test-claim: A world of declared places runs one owner and one record to each; a crossing is one
//   message with a receipt, and clock, weather, news and causes reach across places as recorded
// test-reason: A crossing is what PostgreSQL commits in two partitions and a queue message between,
//   which the pure kernel tests cannot show.

import { inspect } from "node:util";
import {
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
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlKeptWorldStore,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { submitOwnedWorldCommand } from "../src/cloudflare-entry.js";
import { recordCommittedPerceptions } from "../src/perceptions.js";
import { runtimeRouteName } from "../src/routing.js";
import type { WorldCommandInput } from "../src/world-commands.js";
import {
  coin,
  placeOwners,
  placesSource,
  placesWorld,
  room,
  satchel,
  traveller,
  withOpening,
} from "./places-fixture.js";
import { visitorFixture } from "./visitor-fixture.js";
import {
  connectionString,
  type DatabaseFixture,
  type ProvisionedPartition,
  provisionTestWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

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
    expect(await played.where()).toEqual(
      Object.fromEntries(
        [0, 1, 2].flatMap((at) =>
          [traveller(at), satchel(at), coin(at)].map((id) => [id, room(at)]),
        ),
      ),
    );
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

it("sends a traveller with all they carry to another place, once", async () => {
  await play({ places: 3 }, async (played) => {
    const { act, answer, deliver, events, messages, where } = played;
    await pack(played, 1);
    const theirs = [traveller(1), satchel(1), coin(1)];
    await done(act(1, "leave", "place.depart", depart(1, 2)));
    // On the way they are nowhere, and neither place waits for the other.
    const between = await where();
    expect(theirs.map((id) => between[id])).toEqual([undefined, undefined, undefined]);
    for (const index of [1, 2])
      await done(act(index, `rain-free-${index}`, "world.advance", later(played, 1_000n)));

    const [arrival, ...others] = await messages("leave");
    expect(others).toEqual([]);
    const first = await answer(arrival!.scope, arrival!.message);
    expect(await answer(arrival!.scope, arrival!.message)).toEqual(first);
    await deliver();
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
      {
        type: "place.returned",
        place: room(0),
        cause: recorded[2]!.id,
        payload: { check: "place.things-full" },
      },
      { type: "place.refused", place: room(1), cause: recorded[0]!.id },
    ]);
    await done(act(0, "again", "place.depart", depart(0, 1)));
    limits.things = Number.POSITIVE_INFINITY;
  });
}, 60_000);

it("keeps a player in the place they entered, saying so, until players can cross", async () => {
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit } = await visitorFixture(fixture, "places");
    const go = async (exit: string) => {
      const revision = await sql(`SELECT revision FROM clockgrove.partition_states
        WHERE document::text LIKE '%beacon.below%'`);
      return (await submit(exit, exit, BigInt(revision))).value;
    };
    expect((await submit("join")).value).toMatchObject({ status: "committed" });
    expect(await go("north")).toMatchObject({ status: "committed" });
    expect(await go("up")).toMatchObject({ status: "refused", refusal: { code: "other-place" } });
  });
}, 60_000);

it("reaches the owner of the place a request names, and no object for the whole world", async () => {
  // Two rooms share a place, whose owner is named by the first of them.
  const change = (places: Declared) => [
    { placeId: "house", spaces: [room(0), room(1)] },
    { ...places[2]!, placeId: "garden" },
  ];
  await play({ places: 3, change, escaped: true }, async (played) => {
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

    // Authority over one room of a place sends nobody out of another.
    const refused = { status: "refused", refusal: { path: "payload.objectId" } };
    expect((await act(0, "not-mine", "place.depart", depart(1, 2))).value).toMatchObject(refused);
    await done(act(0, "mine", "place.depart", depart(1, 2), undefined, undefined, room(1)));
    await deliver();
    expect((await where())[traveller(1)]).toBe(room(2));
    for (const [mismatches] of await played.replay(await played.records()))
      expect(mismatches).toEqual([]);
  });
}, 60_000);

it("sends nobody the pack keeps in their room, and makes nothing by a name another place has", async () => {
  const whole = { scopeType: "world", scopeId: "clockgrove.places-world" };
  const rules = { crossSpace: "allow" };
  const mobility = {
    archetypes: [{ id: "places.traveller-kind", mobility: "space" }],
    acceptsGifts: [],
    bindings: [{ policyId: "places.mobility", policyVersion: "1", ...whole, rules }],
  };
  await play({ places: 2, visitors: { mobility } }, async (played) => {
    const { act, deliver, where } = played;
    expect((await act(0, "kept", "place.depart", depart(0, 1))).value).toMatchObject({
      status: "refused",
      refusal: { path: "payload.toSpaceId" },
    });
    await done(act(0, "sent", "place.depart", { ...depart(0, 1), objectId: coin(0) }));

    const make = (index: number, key: string, objectId: string) => {
      const pose = { frameId: room(index), frameVersion: 1, coordinates: [100n, 100n] };
      const spatial = { spaceId: room(index), pose };
      const object = { objectId, archetypeId: "places.thing-kind@1", spatial };
      return act(index, key, "object.create", { object });
    };
    const taken = {
      status: "refused",
      refusal: { path: "payload.object.objectId", check: "place.name-taken" },
    };
    // Something on the way, something elsewhere, and something made elsewhere a moment ago.
    expect((await make(1, "coin", coin(0))).value).toMatchObject(taken);
    expect((await make(0, "satchel", satchel(1))).value).toMatchObject(taken);
    await done(make(0, "cup", "cup"));
    expect((await make(1, "second-cup", "cup")).value).toMatchObject(taken);
    await deliver();
    expect((await where())[coin(0)]).toBe(room(1));
  });
}, 60_000);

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
