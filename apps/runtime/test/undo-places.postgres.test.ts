// test-tier: 1
// test-seconds: 50
// test-claim: An undo in a private world of two places takes both back to one point: whoever and whatever
//   crossed is in one place or on its way once, and each place records the undo and replays to its state
// test-reason: An undo, the acts and deliveries that race it and their locks are PostgreSQL transactions.

import { inspect } from "node:util";
import {
  advanceDueWork,
  encodeCanonicalNode,
  encodePartitionState,
  executeStanceAnswer,
  executeWorldCommand,
  type JournalPostCommitNotifier,
  WaitingActTakenBackError,
} from "@clockgrove/application";
import {
  mayUndo,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlDueWorkReader,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldCommandJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { deliverPlaceMessages, readPlaceMessages } from "../src/place-messages.js";
import { type RulePassTarget, recordCommittedRuleFirings } from "../src/rule-firings.js";
import { placeOwners } from "./places-fixture.js";
import { visitorFixture } from "./visitor-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  type ProvisionedPartition,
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
  const world = await visitorFixture(fixture, variant);
  const { authorization, provisioned, sql, submit, target } = world;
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
  const notify: JournalPostCommitNotifier["notify"] = async ({ events }) => {
    const last = events.at(-1);
    if (last) told.push({ scope: last, partitionSequence: last.partitionSequence });
  };
  const owners = placeOwners(client, provisioned, sql, notify);
  return {
    ...owners,
    notify,
    /** Replays each place to its live state. */
    replays: async () => {
      const replayed = await owners.replay(await owners.records());
      expect(replayed.map(([mismatches]) => mismatches)).toEqual([[], []]);
    },
    /** Has the other place turn the pilot away, for want of room. */
    turnAway: async () => {
      limits.things = 1;
      const [arrival] = await owners.messages("send");
      await owners.answer(arrival!.scope, arrival!.message);
      limits.things = Number.POSITIVE_INFINITY;
    },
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

/** The rule passes of a place, which its owner starts for what it was last told of. */
const passRules = (
  { environment, owner, told }: Private,
  partitionId: string,
  beforeSettle = async () => {},
) =>
  withClient(environment, async (client) => {
    const to = told.findLast(({ scope }) => scope.partitionId === partitionId)!;
    const artifacts = new PostgreSqlArtifactStore(client);
    const by = { submit: owner.submitRule.bind(owner), beforeSettle };
    while ((await recordCommittedRuleFirings(client, artifacts, to, by)).continue);
  });

/** A place's clock but for how often it changed. */
const CLOCK = `regexp_replace(clock_policy::text, '"version", ."bigint", "[0-9]+"', '')`;

const UNDO = ["visitor.commons", { action: { kind: "undo" } }] as const;
/** A yes to the undo that the command `undo` asked for. */
const AGREE = [UNDO[0], { action: { kind: "undo-agree", undoId: "undo" } }] as const;

it.each(["crossing", "undo"])("keeps the original leader through %s", async (step) => {
  await playPrivately(async ({ act, sql, provisioned, deliver }) => {
    const { tenantId, worldId, timelineId } = provisioned.partition.target;
    const leader = async () =>
      (
        await sql(`SET app.tenant_id = '${tenantId}'; SET app.principal_id = 'friend';
      SELECT id FROM clockgrove.world_leader('${tenantId}', '${worldId}', '${timelineId}')`)
      )
        .split("\n")
        .at(-1);
    await act("friend", "visitor.join", {}, true);
    if (step === "crossing") {
      await sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,'beacon.store',principal_id,'above','reader-above',roles,grants,privacy_ceiling,now()
        FROM clockgrove.world_memberships WHERE principal_id='reader' AND persona_id='reader-persona'`);
      await act("walk", "visitor.move", { exit: "north" });
      await act("cross", "visitor.move", { exit: "up" });
      expect(
        await sql("SELECT count(*) FROM clockgrove.events WHERE payload->>'crossing'='departs'"),
      ).toBe("1");
      expect(await leader()).toBe("reader-persona");
      await deliver();
      expect(await leader()).toBe("reader-above");
    } else {
      await act("say", "visitor.say", { text: "Hello" });
      await act("out", "visitor.leave", {});
      await act("back", "visitor.join", {});
      expect(await leader()).toBe("friend-persona");
      await act("undo", ...UNDO);
      expect(await leader()).toBe("reader-persona");
    }
  });
});

it.each<[string, (played: Private) => Promise<void>]>([
  ["a traveller", ({ send }) => send()],
  [
    "a traveller turned away",
    async ({ send, turnAway }) => {
      await send();
      await turnAway();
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
      const { act, deliver, pilot, replays, sql } = played;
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
      await replays();
    }).finally(() => {
      limits.things = Number.POSITIVE_INFINITY;
    });
  },
  60_000,
);

it("takes back a game's end in every place, and keeps the points the pack says stay", async () => {
  await playPrivately(async ({ act, attempt, deliver, environment, operate, replays, sql }) => {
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
      const query = vi.spyOn(client, "query");
      await attempt("undo", ...UNDO, false, new PostgreSqlWorldCommandJournal(client));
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
    await replays();
  }, "places-games");
}, 60_000);

it.each([
  ["who then left", "walk bluff send deliver", true],
  ["who is on the way since", "walk bluff send", true],
  ["who was on the way before", "bluff send walk deliver", false],
  ["who is on the way back since", "walk bluff send refuse", true],
  ["who was on the way back before", "bluff send refuse walk deliver", false],
])(
  "keeps closed, once, what the pack says stays, with a character %s",
  async (_, steps, lost) => {
    await playPrivately(async (played) => {
      const { act, attempt, deliver, environment, pilot } = played;
      const { provisioned, replays, send, sql, turnAway } = played;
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
        else if (step === "refuse") {
          await turnAway();
          expect(await pilot()).toBe("");
        } else if (step === "walk") await act("walk", "visitor.move", { exit: "north" });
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
      await replays();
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
      const { act, deliver, pilot, provisioned, send, sql, told } = played;
      await send();
      await deliver();
      const { target, route } = (await elsewhere(provisioned, sql)).partition;
      const { partitionId } = route;
      const point = await sql(`SELECT transaction_id FROM clockgrove.events
        WHERE timeline_id='${target.timelineId}' ORDER BY journal_position DESC LIMIT 1`);
      const wasIncomplete = () =>
        sql(`SELECT (clockgrove.fork_cut_at(tenant_id,world_id,timeline_id,xid,
          btrim(barrier->>'snapshot')::pg_snapshot) #> '{cut,ruleBaseline,incomplete}') ? '${partitionId}'
          FROM clockgrove.fork_points WHERE timeline_id='${target.timelineId}' AND xid='${point}'`);
      expect(await wasIncomplete()).toBe("f");
      const id = "a".repeat(64);
      const going = { toSpaceId: "beacon.gallery", reason: "It rains." };
      const command = encodeCanonicalNode({ schemaVersion: 1, objectId: "beacon.pilot", ...going });
      const home = { commandType: "place.depart", command };
      await sql(`INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
        trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id, disposition, principal_id)
      VALUES ('${target.tenantId}', '${target.worldId}', '${target.timelineId}', '${partitionId}', 'rule-firing:${id}', 'home', 1,
        'send', 1, 1, '{}', '{"evaluation": "{}"}', '${JSON.stringify(home)}', 'trusted:rule:${id}', 'pending', 'system:world:${target.worldId}')`);
      const pass = (beforeSettle?: () => Promise<void>) =>
        passRules(played, partitionId, beforeSettle);
      const asked = `SELECT string_agg(disposition || ' ' || (firing_id = 'rule-firing:${id}'), ' ') FROM clockgrove.rule_firings WHERE rule_id = 'home'`;
      const firings = () => sql(asked);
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
      expect(await wasIncomplete()).toBe("f");
      const waiting = `SELECT count(*) FROM clockgrove.event_dispatches JOIN clockgrove.events USING (tenant_id, event_id) WHERE status = 'pending' AND command_id LIKE 'trusted:rule:%'`;
      expect(await sql(waiting)).toBe(early ? "1" : "0");
      // The undo reaches the other place's owner, whose pass does it once.
      told.length = 0;
      for (let time = 0; time < 2; time++) {
        await deliver();
        await pass();
      }
      await deliver();
      expect(await pilot()).toBe("beacon.gallery");
      expect(await firings()).toBe(`committed ${early}`);
      expect(await wasIncomplete()).toBe("f");
      expect(
        await sql(`SELECT string_agg(type || ' ' || count, ', ' ORDER BY type) FROM (SELECT event_type AS type, count(*)
        FROM clockgrove.events WHERE event_type LIKE 'place.%' GROUP BY 1) AS crossed`),
      ).toBe("place.arrived 2, place.departed 2");
      await played.replays();
    });
  },
  60_000,
);

it("reads the world's inputs again from the first when an undo comes between two pages of them", async () => {
  await playPrivately(async (played) => {
    const { act, answer, deliver, environment, operate, sql } = played;
    const { target } = played.provisioned.partition;
    // One more than a page holds, all from before the act, and the last one's dispatch comes first.
    for (let rain = 1; rain <= 65; rain += 1)
      await operate(`rain-${rain}`, "world.weather.set", { rainIntensity: rain * 100 });
    await act("walk", "visitor.move", { exit: "north" });
    const recorded = `SELECT count(*) FROM clockgrove.events WHERE command_id LIKE 'trusted:place:%' AND event_type = 'weather.changed'`;
    const overtaken = deliverPlaceMessages(async (after) => {
      if (after !== undefined) {
        expect(await sql(recorded)).toBe("64");
        await act("undo", ...UNDO);
      }
      return withClient(environment, (own) =>
        readPlaceMessages(own, target.tenantId, "rain-65:dispatch:world-reactions", after),
      );
    }, answer);
    await expect(overtaken).rejects.toMatchObject({ kind: "undo-line" });
    expect(await sql(recorded)).toBe("0");
    await deliver();
    expect(await sql(recorded)).toBe("65");
  });
}, 60_000);

it("moves no place on to the moment of a pause that was taken back", async () => {
  await playPrivately(async (played) => {
    const { act, answer, deliver, messages, operate, owner, provisioned, scopeOf, sql } = played;
    await act("walk", "visitor.move", { exit: "north" });
    await operate("run", "ResumeWorld");
    await deliver();
    // The first place gets ahead of the other, which must live through that time before the pause.
    await owner.advanceBy(scopeOf(provisioned.partition.route.spaceId), { spanMs: 60_000n });
    await operate("stop", "PauseWorld");
    const [pause] = await messages("stop");
    const stands = `SELECT string_agg(revision || ' ' || simulation_time, ' ') FROM clockgrove.partition_states`;
    await act("undo", ...UNDO);
    const before = await sql(stands);
    await expect(answer(pause!.scope, pause!.message)).rejects.toMatchObject({ kind: "undo-line" });
    expect(await sql(stands)).toBe(before);
  });
}, 60_000);

it("goes on with an advance that another place had not finished at the point", async () => {
  await playPrivately(async (played) => {
    const { act, deliver, environment, notify, provisioned, replays, send, sql } = played;
    await send();
    await deliver();
    const { route, target } = (await elsewhere(provisioned, sql)).partition;
    const principalId = `system:world:${target.worldId}` as never;
    const authorization = { ...provisioned.authorization, principalId };
    const place = `FROM clockgrove.partition_states WHERE partition_id = '${route.partitionId}'`;
    const through = BigInt(await sql(`SELECT simulation_time ${place}`)) + 20_000_000n;
    const open = () => sql(`SELECT coalesce(continuation_command_id, '-') ${place}`);
    // A few events at a time, so that it stops midway, and the rules wait for the rest of what they saw.
    const step = async () => {
      await withClient(environment, async (client) => {
        const journal = new PostgreSqlWorldCommandJournal(client, { notify });
        const dueWork = new PostgreSqlDueWorkReader(client);
        const some = { budget: { maxInputs: 1, maxEvents: 6 }, maxCommands: 1, settle: true };
        const request = { authorization, target, route, through, ...some };
        return advanceDueWork(request, { journal, behavior: provisioned.behavior, dueWork });
      });
      await passRules(played, route.partitionId);
    };
    await step();
    const first = await open();
    expect(first).toMatch(/^trusted:continue:.*:1$/u);
    await act("walk", "visitor.move", { exit: "north" });
    // It comes to its end, which is taken back too: the receipts of that stay, so it goes on under other IDs.
    await step();
    expect(await open()).toBe("-");
    await act("undo", ...UNDO);
    expect(await open()).toBe(`${first}/1`);
    await step();
    expect(await open()).toBe("-");
    const origin = first.slice("trusted:continue:".length, -":1".length) as never;
    const links = await withClient(environment, (client) =>
      new PostgreSqlPersistenceTransactionPort(client).withAuthorization(authorization, (read) =>
        read.getCommandLinks(origin, target.timelineId),
      ),
    );
    expect(links.chunkChildren).toEqual([first, `${first}/1`]);
    await replays();
  });
}, 60_000);

it("refuses what another place had not saved when the world went back, and does it again", async () => {
  await playPrivately(async ({ act, environment, owner, provisioned, replays, scopeOf, sql }) => {
    const tower = await elsewhere(provisioned, sql);
    const { spaceId } = tower.partition.route;
    const scope = scopeOf(spaceId);
    const claimed = await owner.clockOwnerGeneration(scope);
    const generation = await owner.claimClockOwner(scope, "tower", claimed);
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
    await replays();
  });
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

it("lets go of news of another place by what that place had recorded, and cancels only later acts waiting there", async () => {
  await playPrivately(async ({ act, environment, deliver, operate, provisioned, send, sql }) => {
    const { tenantId, worldId, timelineId } = provisioned.partition.target;
    const mine = `'${tenantId}', '${worldId}', '${timelineId}'`;
    const tower = await elsewhere(provisioned, sql);
    const second = tower.partition.route.spaceId;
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
    // Another owner still has this turn in memory when the first owner takes it back.
    const turn = commandRequest(tower, advanceCommand(tower.world, "sent-after", 1_000n, null));
    await act("undo", ...UNDO);
    expect(
      await sql(`SELECT string_agg(concat_ws(' ', (SELECT string_agg(kind, ',') FROM jsonb_object_keys(waiting) kind), leased_until), ';')
        FROM clockgrove.member_news_places`),
    ).toBe("before;before");
    // It is looked at again from where that place stood, whatever this one's numbers are.
    expect(await sql(looked)).toBe(before);
    const waiting = `SELECT string_agg(concat_ws(' ', command_id, refusal ->> 'code'), ';' ORDER BY place) FROM clockgrove.waiting_acts`;
    expect(await sql(waiting)).toBe("sent-before;sent-after taken-back");
    await withClient(environment, async (client) => {
      const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n });
      await expect(
        executeWorldCommand(
          { ...turn, inLine: { turn: true } },
          {
            journal,
            behavior: provisioned.behavior,
          },
        ),
      ).rejects.toBeInstanceOf(WaitingActTakenBackError);
    });
    expect(
      await sql("SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='sent-after'"),
    ).toBe("0");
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
  await playPrivately(async ({ deliver, send, sql }) => {
    await send();
    await deliver();
    // Even the schema's owner, as whom an undo runs, may not where no answer was taken back.
    const clear = `BEGIN; SELECT set_config('app.taking_back', pg_current_xact_id()::text, true),
          set_config('role', pg_get_userbyid(nspowner), true) FROM pg_namespace WHERE nspname = 'clockgrove';
      UPDATE clockgrove.event_dispatches SET consumed_at = NULL, consumed_principal_id = NULL WHERE consumed_at IS NOT NULL`;
    await expect(sql(clear)).rejects.toThrow("consumption disposition is immutable");
  });
}, 60_000);
