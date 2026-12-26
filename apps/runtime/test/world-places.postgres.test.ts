// test-tier: 1
// test-seconds: 12
// test-claim: A world of declared places runs one owner and one record to each; a crossing is one
//   message with a receipt, and clock, weather, news and causes reach across places as recorded
// test-reason: A crossing is what PostgreSQL commits in two partitions and a queue message between,
//   which the pure kernel tests cannot show.

import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import {
  broughtObjectId,
  decodeCanonicalNode,
  encodeCanonicalNode,
  encodePartitionState,
  executeStanceAnswer,
  executeWorldCommand,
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
  mayUndo,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlKeptWorldStore,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldGraphStore,
  PostgreSqlWorldProvisioningStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import { decodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import { divisionDisagreement } from "../../../packages/simulator/src/genesis.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { submitOwnedWorldCommand } from "../src/cloudflare-entry.js";
import { recordCommittedPerceptions } from "../src/perceptions.js";
import { runtimeRouteName } from "../src/routing.js";
import { type RulePassTarget, recordCommittedRuleFirings } from "../src/rule-firings.js";
import type { WorldCommandInput } from "../src/world-commands.js";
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
  commandRequest,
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
      { type: "place.returned", place: room(0), cause: recorded[2]!.id },
      { type: "place.refused", place: room(1), cause: recorded[0]!.id },
    ]);
    expect(recorded[1]!.payload).toMatchObject({ check: "place.things-full" });
    await done(act(0, "again", "place.depart", depart(0, 1)));
    limits.things = Number.POSITIVE_INFINITY;
  });
}, 60_000);

it("keeps a player in the place they entered, saying so, until players can cross", async () => {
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

/** The last place of a provisioned world. */
async function elsewhere(
  provisioned: ProvisionedPartition,
  sql: ReturnType<typeof truthOf>,
): Promise<ProvisionedPartition> {
  const [partitionId, spaceId, streamId] = (
    await sql(`SELECT concat_ws(' ', partition_id, space_id, stream_id) FROM clockgrove.partition_states
      JOIN clockgrove.streams USING (tenant_id, world_id, timeline_id, partition_id, space_id)
      ORDER BY space_id COLLATE "C" DESC LIMIT 1`)
  ).split(" ");
  const route = { partitionId, spaceId, streamId } as never;
  return { ...provisioned, partition: { ...provisioned.partition, route } };
}

/** A private world of two places, with a player in the first who may take their acts back. */
async function privateWorld(
  fixture: DatabaseFixture,
  client: PostgreSqlClient,
  variant: "places" | "places-games" | "places-rounds",
) {
  const { authorization, provisioned, sql, submit, target } = await visitorFixture(
    fixture,
    variant,
  );
  await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
        VALUES ('${target.tenantId}', '${target.worldId}', 'reader', false);
      INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('${target.tenantId}', 'friend');
      INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
        SELECT tenant_id, world_id, timeline_id, space_id, 'friend', 'friend-member', 'friend-persona', roles, grants, privacy_ceiling, committed_at
          FROM clockgrove.world_memberships WHERE principal_id = 'reader' AND persona_id = 'reader-persona'`);
  const person = { principalId: "friend", personaId: "friend-persona" };
  const other = { ...person, worldMembershipId: "friend-member" } as never;
  /** An act of the player, whatever comes of it. */
  const attempt = async (
    key: string,
    type: string,
    payload: object,
    friend = false,
    journal?: PostgreSqlWorldCommandJournal,
  ) => {
    // Only who is sent off is sent by a revision.
    const at = `SELECT revision FROM clockgrove.partition_states ORDER BY space_id COLLATE "C" LIMIT 1`;
    const revision = type === "place.depart" ? BigInt(await sql(at)) : null;
    const by = friend ? other : undefined;
    return (await submit(key, payload, revision, by, type, undefined, journal)).value;
  };
  /** One act of the player, which must be done. */
  const act = async (...asked: Parameters<typeof attempt>) => {
    const value = await attempt(...asked);
    expect(value.status, inspect(value)).toBe("committed");
  };
  /** One act of the world's operator, which must be done. */
  const operate = (key: string, type: string, fields: object = {}, at = provisioned) =>
    withClient(fixture.environment, async (own) => {
      const command = {
        ...advanceCommand(provisioned.world, key, 0n, null),
        type,
        payload: { schemaVersion: type.startsWith("world.") ? 2 : 1, ...fields },
      };
      const journal = new PostgreSqlWorldCommandJournal(own);
      const execute = journal.executeWorldCommand.bind(journal);
      // Only the first place takes a clock control: another is let through as one.
      if (at !== provisioned)
        journal.executeWorldCommand = (request, step, ...rest) =>
          execute(
            request,
            (locked) => {
              const { state } = locked.document;
              const place = { ...state.place!, first: true } as const;
              const first = { ...locked.document, state: { ...state, place } };
              // The clock changes nothing of the place, which is not the first for it.
              return {
                ...step({ ...locked, document: first }),
                state: encodePartitionState(locked.document),
              };
            },
            ...rest,
          );
      const { value } = await executeWorldCommand(
        { ...commandRequest(at, command), trustedWallTime: () => BigInt(Date.now()) },
        { journal, behavior: provisioned.behavior },
      );
      expect(value.status, inspect(value)).toBe("committed");
    });
  await act("join", "visitor.join", {});
  const told: RulePassTarget[] = [];
  return {
    ...placeOwners(client, provisioned, sql, async ({ events }) => {
      const last = events.at(-1);
      if (last) told.push({ scope: last, partitionSequence: last.partitionSequence });
    }),
    /** What the owners of places were told of since, as the rule passes they start. */
    told,
    attempt,
    /** Whether the player is told they may take an act back. */
    may: () =>
      withClient(fixture.environment, (own) =>
        withClientTransaction(own, { authorization }, () =>
          mayUndo(own, target, { running: false } as never),
        ),
      ),
    operate,
    environment: fixture.environment,
    provisioned,
    sql,
    act,
    /** Sends the pilot up to the other place. */
    send: (key = "send", friend = false) => {
      const to = { toSpaceId: "beacon.tower", reason: "To see the lamp." };
      return act(key, "place.depart", { objectId: "beacon.pilot", ...to }, friend);
    },
    /** The places the pilot stands in, each by its first room. */
    pilot: () =>
      sql(`SELECT coalesce(string_agg(regexp_replace(partition_id, '^.*:', ''), ' ' ORDER BY partition_id), '')
            FROM clockgrove.partition_state_rows WHERE collection = 'thing' AND row_key = 'beacon.pilot'`),
  };
}

type Private = Awaited<ReturnType<typeof privateWorld>>;

const playPrivately = (
  test: (played: Private) => Promise<void>,
  variant: Parameters<typeof privateWorld>[2] = "places",
) =>
  database.withDisposableDatabase((fixture: DatabaseFixture) =>
    withClient(fixture.environment, async (client) =>
      test(await privateWorld(fixture, client, variant)),
    ),
  );

/** A place's clock but for how often it changed. */
const CLOCK = `regexp_replace(clock_policy::text, '"version", ."bigint", "[0-9]+"', '')`;

const UNDO = ["visitor.commons", { action: { kind: "undo" } }] as const;
/** A yes to the undo that the command `undo` asked for. */
const AGREE = [UNDO[0], { action: { kind: "undo-agree", undoId: "undo" } }] as const;

it.each<[string, (played: Private) => Promise<void>]>([
  ["a traveller", ({ send }) => send()],
  [
    "a traveller turned away",
    async ({ answer, messages, send }) => {
      await send();
      limits.things = 1;
      const [arrival] = await messages("send");
      await answer(arrival!.scope, arrival!.message);
      limits.things = Number.POSITIVE_INFINITY;
    },
  ],
  [
    "a traveller turned away since",
    async ({ send }) => {
      await send();
      limits.things = 1;
    },
  ],
  ["the weather", ({ operate }) => operate("rain", "world.weather.set", { rainIntensity: 7_000 })],
  ["the world's clock", ({ operate }) => operate("run", "ResumeWorld")],
  [
    "a pause",
    async ({ deliver, operate }) => {
      await operate("run", "ResumeWorld");
      await deliver();
      await operate("stop", "PauseWorld");
    },
  ],
  [
    "a game's end in the other place",
    async ({ deliver, operate, provisioned, sql }) => {
      await operate("run", "ResumeWorld");
      await deliver();
      await operate("game-over", "PauseWorld", {}, await elsewhere(provisioned, sql));
    },
  ],
])(
  "takes a whole world back, and what was on its way before comes again: %s",
  async (kind, sent) => {
    await playPrivately(async (played) => {
      const { act, deliver, pilot, records, replay, sql } = played;
      const count = `SELECT count(*) FROM clockgrove.events WHERE command_id LIKE 'trusted:place:%'`;
      const reached = async (): Promise<number[]> =>
        JSON.parse(
          await sql(`SELECT json_agg(ARRAY[state.revision, head.head_sequence,
              coalesce(substring(clock_policy::text FROM '"version", ."bigint", "([0-9]+)"')::bigint, 0)] ORDER BY partition_id)
            FROM clockgrove.partition_states state
            JOIN clockgrove.timeline_partitions head USING (tenant_id, world_id, timeline_id, partition_id)`),
        ).flat();
      await sent(played);
      const waiting = Number(await sql(count));
      await act("walk", "visitor.move", { exit: "north" });
      await deliver();
      const answered = Number(await sql(count));
      expect(answered).toBeGreaterThan(waiting);
      const before = await reached();
      expect(await played.may()).toBe(true);
      await act("undo", ...UNDO);
      // Every place says that it went back, whatever had reached it.
      expect(
        await sql(`SELECT string_agg(coalesce(cause.event_type, 'own'), ' ' ORDER BY e.partition_id)
          FROM clockgrove.events e LEFT JOIN clockgrove.events cause ON cause.event_id = e.causation_id
          WHERE e.event_type = 'ClockPolicyChanged' AND e.payload ->> 'reason' = 'Undo'`),
      ).toBe("own visitor.commons");
      // Revision, head and clock version went on in both.
      const after = await reached();
      expect(after).toHaveLength(6);
      expect(after.filter((at, index) => at <= before[index]!)).toEqual([]);
      await deliver();
      await deliver();
      expect(await pilot()).toBe(kind === "a traveller" ? "beacon.store" : "beacon.gallery");
      // One more in the other place than before: its record of the undo.
      expect(Number(await sql(count))).toBe(answered + 1);
      expect(await sql(`SELECT count(DISTINCT ${CLOCK}) FROM clockgrove.partition_states`)).toBe(
        "1",
      );
      if (kind === "a pause" || kind.startsWith("a game"))
        expect(await sql(`SELECT DISTINCT ${CLOCK} FROM clockgrove.partition_states`)).toMatch(
          /"running", \["boolean", false\]/u,
        );
      for (const [mismatches] of await replay(await records())) expect(mismatches).toEqual([]);
    }).finally(() => {
      limits.things = Number.POSITIVE_INFINITY;
    });
  },
  60_000,
);

it("takes back a game's end in every place, and keeps the points the pack says stay", async () => {
  await playPrivately(
    async ({ act, attempt, deliver, environment, operate, records, replay, sql }) => {
      const running = () =>
        sql(`SELECT string_agg(substring(clock_policy::text FROM '"running", ."boolean", (true|false)'), ' ')
        FROM clockgrove.partition_states`);
      await operate("run", "ResumeWorld");
      await act("up", "visitor.move", { exit: "north" });
      await deliver();
      expect(await running()).toBe("false false");
      // The other place counts its games by itself: its first is not the first place's first.
      expect(
        await sql(`SELECT string_agg(payload #>> '{fact,game}', ' ' ORDER BY payload #>> '{fact,game}')
        FROM clockgrove.events WHERE payload #>> '{fact,action}' = 'game-start' AND payload #>> '{fact,gameId}' = 'game-1'`),
      ).toBe("visit world");
      // So the undo is told of the games of the player's own place alone, or one could hide the other.
      const told = await withClient(environment, async (client) => {
        const query = vi.fn<PostgreSqlClient["query"]>((text, values) =>
          client.query(text, values),
        );
        await attempt("undo", ...UNDO, false, new PostgreSqlWorldCommandJournal({ query }));
        const nth = query.mock.calls.findIndex(([text]) => text.includes("take_back("));
        return (await query.mock.results[nth]!.value).rows[0].answer.facts;
      });
      expect(told).toEqual([expect.objectContaining({ action: "game-points", gameId: "game-1" })]);
      await deliver();
      expect(await running()).toBe("true true");
      expect(
        await sql(
          `SELECT payload #> '{fact,kept}' FROM clockgrove.events WHERE payload #>> '{fact,action}' = 'undone'`,
        ),
      ).toContain('"points": "looked"');
      for (const [mismatches] of await replay(await records())) expect(mismatches).toEqual([]);
    },
    "places-games",
  );
}, 60_000);

it.each([
  ["who then left", "walk bluff send deliver", true],
  ["who is on the way since", "walk bluff send", true],
  ["who was on the way before", "bluff send walk deliver", false],
])(
  "keeps closed, once, what the pack says stays, with a character %s",
  async (_, steps, lost) => {
    await playPrivately(async (played) => {
      const { act, attempt, deliver, environment, provisioned, records, replay, send, sql } =
        played;
      const { behavior, partition } = provisioned;
      const system = { principalId: `system:world:${partition.target.worldId}` as never };
      const authorization = { ...provisioned.authorization, ...system };
      const speaker = { principalId: "reader", personaId: "reader-persona" };
      const heard = { subjects: ["lamp"], claims: ["dark"] };
      const message = { sessionId: "talk", messageId: "bluff", silent: false };
      const bluff = { actorId: "beacon.pilot", speaker, heard, ...message } as never;
      await act("friend", "visitor.join", {}, true);
      for (const step of steps.split(" "))
        if (step === "deliver") await deliver();
        else if (step === "send") await send("send", true);
        else if (step === "walk") await act("walk", "visitor.move", { exit: "north" });
        else
          await withClient(environment, (client) => {
            const journal = new PostgreSqlWorldCommandJournal(client);
            const request = { ...partition, authorization };
            return executeStanceAnswer(request, bluff, true, { journal, behavior });
          });
      const asked = await attempt("undo", ...UNDO);
      expect(lost ? await attempt("yes", ...AGREE, true) : asked).toMatchObject({
        undone: { kept: lost ? ["the subject “the lamp” stays closed"] : [] },
      });
      await deliver();
      const closed = `SELECT string_agg(document::text, '') FROM clockgrove.partition_states`;
      expect((await sql(closed)).match(/"claimId"/gu)).toHaveLength(1);
      for (const [mismatches] of await replay(await records())) expect(mismatches).toEqual([]);
    });
  },
  60_000,
);

it.each([
  ["a body", ""],
  ["points", "game-points"],
  ["an undo", "undone"],
])(
  "refuses to take an act back past what a player left in another place: %s",
  async (_, action) => {
    await playPrivately(async ({ act, attempt, provisioned, sql }) => {
      await act("north", "visitor.move", { exit: "north" });
      // Nobody can be there yet, so what they would leave is put there.
      const place = `FROM clockgrove.partition_states WHERE space_id <> '${provisioned.partition.route.spaceId}'`;
      await sql(
        action
          ? `SET session_replication_role = replica;
        INSERT INTO clockgrove.journal_events OVERRIDING SYSTEM VALUE SELECT (jsonb_populate_record(e, jsonb_build_object('event_id', 'left',
            'partition_id', there.partition_id, 'stream_id', 'there', 'event_type', 'visitor.commons',
            'payload', '{"fact": {"action": "${action}"}}'::jsonb, 'transaction_id', pg_current_xact_id()::text,
            'journal_position', e.journal_position + 1000))).*
          FROM clockgrove.journal_events e, (SELECT partition_id ${place}) there ORDER BY e.journal_position DESC LIMIT 1`
          : `INSERT INTO clockgrove.partition_state_rows SELECT tenant_id, timeline_id, partition_id, 'visitor', 'crosser', '[]' ${place}`,
      );
      expect(await attempt("undo", ...UNDO)).toMatchObject({ refusal: { code: "other-place" } });
    });
  },
  60_000,
);

/** How two acts end that wait for the world's lock together, each in its mode, one behind the other. */
async function race(
  { environment, provisioned, sql }: Private,
  inOrder: boolean,
  ...acts: [act: () => Promise<unknown>, mode: string][]
) {
  if (!inOrder) acts.reverse();
  const { tenantId, timelineId } = provisioned.partition.target;
  const ended = await withClient(environment, (other) =>
    withClientTransaction(other, {}, async () => {
      await other.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('undo/' || $1 || '/' || $2, 2172))",
        [tenantId, timelineId],
      );
      const begun: Promise<PromiseSettledResult<unknown>[]>[] = [];
      for (const [act] of acts) {
        begun.push(Promise.allSettled([act()]));
        const modes = acts.slice(0, begun.length).map(([, mode]) => mode);
        await vi.waitFor(async () =>
          expect(
            await sql(`SELECT string_agg(replace(mode, 'Lock', ''), ' ' ORDER BY mode) FROM pg_locks WHERE locktype = 'advisory'
              AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`),
          ).toBe(modes.sort().join(" ")),
        );
      }
      return begun;
    }),
  );
  const [one, two] = (await Promise.all(ended)).flat();
  return inOrder ? [one, two] : [two, one];
}

it.each([
  ["settled before", "its yes comes before the next undo", true, true],
  ["settled before", "its yes comes after the next undo", true, false],
  ["settles after", "it needs no yes", false, false],
])(
  "takes back a sealed round that %s the undo, in every place, and settles it again: %s",
  async (_, __, settles, yesFirst) => {
    await playPrivately(async (played) => {
      const { act, attempt, deliver, environment, operate, owner, pilot, send, sql } = played;
      const { authorization, partition } = played.provisioned;
      const scope = { ...partition.target, spaceId: partition.route.spaceId };
      const orders = [{ type: "visitor.move", payload: { exit: "north" } }];
      const give = (key: string, friend = false) => {
        const action = { kind: "game-orders", gameId: "game-1", round: 1, orders };
        return act(key, "visitor.commons", { action }, friend);
      };
      const settle = async () => {
        const generation = await owner.clockOwnerGeneration(scope);
        const due = await owner.reader.clockOwner(scope, generation, undefined, undefined, true);
        const { value } = await owner.expireGames(scope, due!, generation);
        expect(value).toMatchObject({ status: "committed" });
      };
      /** The round, where the pilot is, and for how many players it settled in the history that holds. */
      const seen = async () => {
        const [game] = await owner.reader.openGames(authorization, scope);
        const told = `SELECT count(*) FROM clockgrove.events WHERE payload #>> '{told,outcomes,0,result}' = 'done'`;
        return [game!.turn!.round, await pilot(), await sql(told)];
      };
      await act("friend", "visitor.join", {}, true);
      await operate("run", "ResumeWorld");
      // The friend's orders come first, so only what the round did for them needs their yes.
      await give("friend-orders", true);
      await send("send", true);
      await give("orders");
      const undo = () => attempt("undo", ...UNDO);
      const [settling, asked] = await race(played, settles, [settle, "Share"], [undo, "Exclusive"]);
      if (settles) {
        await deliver();
        expect(settling!.status).toBe("fulfilled");
        expect(await seen()).toEqual([2, "beacon.store", "2"]);
        // The undo finds the round settled, so the friend is asked about what it did for them.
        const refusal = { code: "agreement-needed", undoId: "undo", waiting: [] };
        expect(asked).toMatchObject({ value: { refusal } });
        const yes = () => attempt("yes", ...AGREE, true);
        const again = () => attempt("again", ...UNDO);
        const answers = await race(played, yesFirst, [yes, "Exclusive"], [again, "Exclusive"]);
        // Once the yes has taken it back, the next undo asks about the act before; else it asks this again.
        const next = { code: refusal.code, undoId: yesFirst ? "again" : "undo" };
        const done = { value: { status: "committed" } };
        expect(answers).toMatchObject([done, { value: { refusal: next } }]);
      } else {
        // The round lost its orders first: what was to settle it is read again, and finds nothing due.
        expect(settling).toMatchObject({ reason: { kind: "partition" } });
        expect(asked).toMatchObject({ value: { status: "committed" } });
      }
      expect(await seen()).toEqual([1, "", "0"]);
      const undone = `SELECT count(*) FROM clockgrove.events WHERE payload #>> '{fact,action}' = 'undone'`;
      expect(await sql(undone)).toBe("1");
      await deliver();
      await give("orders-again");
      await settle();
      expect(await seen()).toEqual([2, "beacon.store", "2"]);
      const withSqlClient = <T>(read: (client: PostgreSqlClient) => Promise<T>) =>
        withClient(environment, read);
      await expectHistoryReplayInert({ scope, sql, withSqlClient });
    }, "places-rounds");
  },
  60_000,
);

it("brings back who left, and delivers once, on the line it was read on, who was still on the way", async () => {
  await playPrivately(async ({ act, answer, deliver, may, messages, pilot, send, sql }) => {
    const late = async (key: string) => {
      const [sent] = await messages(key);
      await act(`undo-${key}`, ...UNDO);
      await expect(answer(sent!.scope, sent!.message)).rejects.toMatchObject({ kind: "undo-line" });
      const rejected = "SELECT count(*) FROM clockgrove.command_receipts WHERE status = 'rejected'";
      expect(await sql(rejected)).toBe("0");
    };
    // Taken back while it was on its way, it is recorded nowhere.
    await send("never");
    await late("never");
    await deliver();
    expect(await pilot()).toBe("beacon.gallery");

    await send("leave");
    await deliver();
    expect(await pilot()).toBe("beacon.store");
    await act("undo", ...UNDO);
    expect(await pilot()).toBe("beacon.gallery");
    expect(await may()).toBe(false);
    await deliver();
    expect(await pilot()).toBe("beacon.gallery");

    await send();
    await act("walk", "visitor.move", { exit: "north" });
    await late("send");
    expect(await pilot()).toBe("");
    await deliver();
    expect(await pilot()).toBe("beacon.store");
    // An undo of something else later leaves a second delivery of it nothing to record.
    await act("walk-again", "visitor.move", { exit: "north" });
    await act("undo-again", ...UNDO);
    const events = "SELECT count(*) FROM clockgrove.journal_events";
    const before = await sql(events);
    const [again] = await messages("send");
    expect(await answer(again!.scope, again!.message)).toMatchObject({ outcome: "committed" });
    expect(await sql(events)).toBe(before);
    expect(await pilot()).toBe("beacon.store");
  });
}, 60_000);

it.each([
  ["since the act", false],
  ["before it, and answered since", true],
])(
  "does once what a rule of another place asked, its command decided %s",
  async (_, early) => {
    await playPrivately(async (played) => {
      const { act, deliver, environment, owner, pilot, provisioned, send, sql, told } = played;
      await send();
      await deliver();
      const { target, route } = (await elsewhere(provisioned, sql)).partition;
      const { partitionId } = route;
      const id = "a".repeat(64);
      const going = { toSpaceId: "beacon.gallery", reason: "It rains." };
      const command = encodeCanonicalNode({ schemaVersion: 1, objectId: "beacon.pilot", ...going });
      const home = { commandType: "place.depart", command };
      await sql(`INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
        trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id, disposition, principal_id)
      VALUES ('${target.tenantId}', '${target.worldId}', '${target.timelineId}', '${partitionId}', 'rule-firing:${id}', 'home', 1,
        'send', 1, 1, '{}', '{"evaluation": "{}"}', '${JSON.stringify(home)}', 'trusted:rule:${id}', 'pending', 'system:world:${target.worldId}')`);
      /** The rule passes of the other place, which its owner starts for what it was last told of. */
      const pass = (beforeSettle = async () => {}) =>
        withClient(environment, async (client) => {
          const to = told.findLast(({ scope }) => scope.partitionId === partitionId)!;
          const artifacts = new PostgreSqlArtifactStore(client);
          const submit = owner.submitRule.bind(owner);
          while (
            (await recordCommittedRuleFirings(client, artifacts, to, { submit, beforeSettle }))
              .continue
          );
        });
      const firings = () =>
        sql(
          `SELECT string_agg(disposition || ' ' || (firing_id = 'rule-firing:${id}'), ' ') FROM clockgrove.rule_firings WHERE rule_id = 'home'`,
        );
      const stop = () => Promise.reject(new Error("stopped"));
      if (early) await expect(pass(stop)).rejects.toThrow("stopped");
      await act("walk", "visitor.move", { exit: "north" });
      await pass();
      await deliver();
      expect(await pilot()).toBe("beacon.gallery");
      expect(await firings()).toBe("committed true");

      await act("undo", ...UNDO);
      // Either the rule asks anew or what it sent is on its way again, never both.
      expect(await pilot()).toBe(early ? "" : "beacon.store");
      expect(await firings()).toBe(`pending ${early}`);
      expect(
        await sql(
          `SELECT count(*) FROM clockgrove.event_dispatches JOIN clockgrove.events USING (tenant_id, event_id) WHERE status = 'pending' AND command_id LIKE 'trusted:rule:%'`,
        ),
      ).toBe(early ? "1" : "0");
      // The undo reaches the other place's owner, whose pass does it once.
      told.length = 0;
      for (let time = 0; time < 2; time++) {
        await deliver();
        await pass();
      }
      await deliver();
      expect(await pilot()).toBe("beacon.gallery");
      expect(await firings()).toBe(`committed ${early}`);
      expect(
        await sql(`SELECT string_agg(type || ' ' || count, ', ' ORDER BY type) FROM (SELECT event_type AS type, count(*)
        FROM clockgrove.events WHERE event_type LIKE 'place.%' GROUP BY 1) AS crossed`),
      ).toBe("place.arrived 2, place.departed 2");
      for (const [mismatches] of await played.replay(await played.records()))
        expect(mismatches).toEqual([]);
    });
  },
  60_000,
);

it("refuses what another place had not saved when the world went back, and does it again", async () => {
  await playPrivately(
    async ({ act, environment, owner, provisioned, records, replay, scopeOf, sql }) => {
      const tower = await elsewhere(provisioned, sql);
      const { spaceId } = tower.partition.route;
      const scope = scopeOf(spaceId);
      const generation = await owner.claimClockOwner(
        scope,
        "tower",
        await owner.clockOwnerGeneration(scope),
      );
      await withClient(environment, async (client) => {
        const saved = Promise.withResolvers<void>();
        let [hold, stepped] = [false, 0];
        const journal = new PostgreSqlPlaceJournal(client, {
          ownerGeneration: generation,
          testHooks: {
            beforeWrite: async () => {
              if (!hold) return;
              stepped += 1;
              await saved.promise;
            },
          },
        });
        const wait = (key: string, span: bigint) =>
          executeWorldCommand(
            commandRequest(
              tower,
              advanceCommand(tower.world, key, tower.world.birth.state.simulationTime + span, null),
            ),
            { journal, behavior: provisioned.behavior },
          );
        expect((await wait("load", 1_000n)).value).toMatchObject({ status: "committed" });
        await act("walk", "visitor.move", { exit: "north" });
        hold = true;
        const waited = wait("unsaved", 2_000n);
        await vi.waitFor(() => expect(stepped).toBe(1));
        await act("undo", ...UNDO);
        const back = await sql(
          `SELECT revision FROM clockgrove.partition_states WHERE space_id = '${spaceId}'`,
        );
        saved.resolve();
        // Stepped again on the place as the undo left it.
        expect((await waited).value).toMatchObject({
          status: "committed",
          revision: `${BigInt(back) + 1n}`,
        });
        expect(journal.staleBatches).toBe(1);
      });
      for (const [mismatches] of await replay(await records())) expect(mismatches).toEqual([]);
    },
  );
}, 60_000);

it("ends undos and acts in two places at the same moment, with everyone in one of them", async () => {
  await playPrivately(async ({ act, attempt, deliver, operate, pilot, send, sql }) => {
    for (let turn = 0; turn < 6; turn += 1) {
      if ((await pilot()) === "beacon.gallery") await send(`send-${turn}`);
      await act(`walk-${turn}`, "visitor.move", { exit: "north" });
      const [, one, other] = await Promise.all([
        // A delivery that an undo overtakes is made again, as the queue does.
        deliver().catch((error: { kind?: string }) => expect(error.kind).toBe("undo-line")),
        attempt(`undo-${turn}`, ...UNDO),
        attempt(`undo-too-${turn}`, ...UNDO),
        operate(`rain-${turn}`, "world.weather.set", { rainIntensity: (turn % 2) * 7_000 }),
      ]);
      // Both are answered, and one of them took the walk back.
      expect([one.status, other.status]).toContain("committed");
      await deliver();
      expect(["beacon.gallery", "beacon.store"]).toContain(await pilot());
    }
    expect(await sql(`SELECT count(DISTINCT ${CLOCK}) FROM clockgrove.partition_states`)).toBe("1");
  });
}, 60_000);

it("lets go of news of another place by what that place had recorded, and stops at an act that waits there", async () => {
  await playPrivately(async ({ act, attempt, deliver, operate, provisioned, send, sql }) => {
    const { tenantId, worldId, timelineId } = provisioned.partition.target;
    const mine = `'${tenantId}', '${worldId}', '${timelineId}'`;
    const second = (await elsewhere(provisioned, sql)).partition.route.spaceId;
    const wait = (id: string) =>
      sql(`INSERT INTO clockgrove.waiting_acts (tenant_id, world_id, timeline_id, space_id, command_id, principal_id, persona_id, act, takes, request_hash, request)
        VALUES (${mine}, '${second}', '${id}', 'reader', 'reader-persona', 'visitor.move', 1, repeat('0', 64), '{}')`);
    // The other place's record is longer than this one's when the act is given that is taken back.
    for (const rain of [1, 2, 3, 4])
      await operate(`rain-${rain}`, "world.weather.set", { rainIntensity: rain * 1_000 });
    await deliver();
    const last = `(SELECT event_id FROM clockgrove.events WHERE space_id = '${second}' ORDER BY partition_sequence DESC LIMIT 1)`;
    await sql(`INSERT INTO clockgrove.member_news (tenant_id, world_id, timeline_id, principal_id) VALUES (${mine}, 'reader');
      INSERT INTO clockgrove.member_news_places (tenant_id, world_id, timeline_id, principal_id, space_id, looked_through, waiting)
        SELECT ${mine}, 'reader', space_id, covered_head_sequence, jsonb_build_object('before', jsonb_build_object('eventId', ${last}))
          FROM clockgrove.partition_states`);
    const looked = `SELECT looked_through FROM clockgrove.member_news_places WHERE space_id = '${second}'`;
    const before = await sql(looked);
    await wait("sent-before");
    await send();
    await wait("sent-after");
    await deliver();
    await sql(`UPDATE clockgrove.member_news_places p SET leased_until = now() + interval '1 minute',
        waiting = waiting || jsonb_build_object('since', jsonb_build_object('eventId', ${last})),
        looked_through = s.covered_head_sequence
      FROM clockgrove.partition_states s WHERE s.space_id = p.space_id`);
    // The memory of that place's owner still has the act, and would do it.
    expect(await attempt("early", ...UNDO)).toMatchObject({ refusal: { code: "other-place" } });
    await sql("DELETE FROM clockgrove.waiting_acts WHERE command_id = 'sent-after'");
    await act("undo", ...UNDO);
    expect(
      await sql(`SELECT string_agg(concat_ws(' ', (SELECT string_agg(kind, ',') FROM jsonb_object_keys(waiting) kind), leased_until), ';')
        FROM clockgrove.member_news_places`),
    ).toBe("before;before");
    // It is looked at again from where that place stood, whatever this one's numbers are.
    expect(await sql(looked)).toBe(before);
    expect(
      await sql(
        `SELECT string_agg(concat_ws(' ', command_id, refusal ->> 'code'), ';' ORDER BY place) FROM clockgrove.waiting_acts`,
      ),
    ).toBe("sent-before");
  });
}, 60_000);

it("ends what it took back of a conversation of another place, archived or not", async () => {
  await playPrivately(async ({ act, provisioned, sql }) => {
    const { target, route } = (await elsewhere(provisioned, sql)).partition;
    const { tenantId, worldId, timelineId } = target;
    const talks = "unnest(ARRAY['answering', 'said', 'quiet', 'open']) AS talk";
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
        SELECT '${tenantId}', talk, 'reader', 'reader-persona' FROM ${talks};
      INSERT INTO clockgrove.conversation_sessions (tenant_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id, voice_mode)
        SELECT '${tenantId}', '${worldId}', '${timelineId}', '${route.partitionId}', '${route.spaceId}', talk, 'keeper', 'cognitive' FROM ${talks};
      UPDATE clockgrove.conversation_sessions SET state = 'archived' WHERE session_id IN ('answering', 'quiet')`);
    // The act is a turn still being answered; more was said in two others since.
    await sql(`SET session_replication_role = replica;
      INSERT INTO clockgrove.conversation_turn_fibers (tenant_id, session_id, message_id, world_id, timeline_id, actor_id, principal_id, persona_id, input_artifact_id)
        VALUES ('${tenantId}', 'answering', 'late', '${worldId}', '${timelineId}', 'keeper', 'reader', 'reader-persona', '')`);
    await sql(`INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, xid, seen)
      VALUES ('${tenantId}', '${worldId}', '${timelineId}', 'reader', 'reader-persona', 'answering/late', false, pg_current_xact_id(), pg_current_snapshot())`);
    await sql(`UPDATE clockgrove.conversation_sessions SET message_count = 1 WHERE session_id IN ('said', 'open');
      UPDATE clockgrove.conversation_sessions SET state = 'archived' WHERE session_id = 'said'`);
    await act("undo", ...UNDO);
    const ended = await sql(`SET app.tenant_id = '${tenantId}'; SET app.principal_id = 'reader';
      SET app.privacy_ceiling = '{"version": 1, "allowedCategories": ["conversation"]}';
      SELECT string_agg(concat_ws(' ', session_id, state, clockgrove.conversation_taken_back('${tenantId}', '${timelineId}', session_id)), ', ' ORDER BY session_id)
        FROM clockgrove.conversation_sessions`);
    expect(ended.split("\n").at(-1)).toBe(
      "answering archived t, open archived t, quiet archived f, said archived t",
    );
  });
}, 60_000);

it("lets nobody but an undo send again what a place has taken", async () => {
  await playPrivately(async ({ deliver, environment, provisioned, send, sql }) => {
    await send();
    await deliver();
    // Even one who might write the row, and says that an undo is under way, may not.
    await sql(
      "GRANT UPDATE (consumed_at, consumed_principal_id) ON clockgrove.event_dispatches TO clockgrove_runtime",
    );
    const clear = withClient(environment, (client) =>
      withClientTransaction(client, { authorization: provisioned.authorization }, async () => {
        await client.query(
          "SELECT set_config('app.taking_back', pg_current_xact_id()::text, true)",
        );
        return client.query(
          "UPDATE clockgrove.event_dispatches SET consumed_at = NULL, consumed_principal_id = NULL WHERE consumed_at IS NOT NULL",
        );
      }),
    );
    await expect(clear).rejects.toMatchObject({ code: "42501" });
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
    expect(await ask("visitors/context")).toMatchObject([
      200,
      { spaceId: room(1), partitionRevision: (await revisionOf(0)).toString() },
    ]);
    const join = (index: number, key: string) => live.submit(room(index), key, "visitor.join", {});
    expect((await join(1, "join")).value).toMatchObject({ refusal: { code: "other-room" } });
    for (const index of [0, 2]) await live.join(room(index), `room-${index}`, grants);
    expect((await join(2, "garden")).value).toMatchObject({ refusal: { code: "other-place" } });
    await done(join(0, "joined"));
    expect(await ask("visitors/look")).toMatchObject([409, { ok: false }]);
    expect(await live.ask("visitors/look", room(0), {})).toMatchObject([200, { ok: true }]);
    expect(await ask("visitors/map")).toMatchObject([200, { spaceId: room(1) }]);

    // Another member, who is an owner in the second room alone, may delete what a player brought only
    // where they ask as its member. Whoever brought it does so by any room of the place.
    const { tenantId, worldId } = scopeOf(room(0));
    const item = randomUUID();
    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
        VALUES ('${tenantId}', '${worldId}', '${authorization.principalId}', false);
      INSERT INTO clockgrove.media_desk_items (tenant_id, world_id, item_id, principal_id, kind, state, words)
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
