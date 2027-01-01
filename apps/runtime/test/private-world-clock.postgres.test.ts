// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A private world takes its town's running clock, and one nobody visited catches up to the very events and state of one that lived through the same time; only a private world's clock may rest, which it does in a sealed round but not in an ordered turn someone waits to be told of, and one that moves with play wakes itself for any time still to be lived through.
import {
  decodeClockCommand,
  encodeCanonicalNode,
  executeWorldCommand,
} from "@clockgrove/application";
import { type PostgreSqlClient, PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { roundsWait } from "../src/world-news-kinds.js";
import {
  fingerprint,
  openTown,
  packBirth,
  partitionOf,
  start,
  TOWN,
} from "./kept-world-fixture.js";
import { roundsGame } from "./rounds-game.js";
import {
  advanceCommand,
  commandRequest,
  holdCluster,
  type ProvisionedPartition,
  packWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const MINUTE = 60_000n;
let cluster: Awaited<ReturnType<typeof holdCluster>>;
beforeAll(async () => {
  cluster = await holdCluster((opened) => openTown(opened, 5));
}, 60_000);
afterAll(() => cluster?.close());

const scopeOf = ({ partition }: ProvisionedPartition) => ({
  ...partition.target,
  spaceId: partition.route.spaceId,
});

it("finds the world as if its time had been lived through, however long nobody came", async () => {
  const truth = truthOf(cluster.fixture);
  const world = await testWorld("../packages/simulator/test/fixtures/neutral/fixture/reference");
  const pack = packBirth(world);
  await withClient(cluster.fixture.environment, async (client: PostgreSqlClient) => {
    const born = async (caseId: string) =>
      partitionOf(cluster.fixture, world, await start(client, pack, caseId));
    const [town, lived, rested] = [
      await born("town"),
      await born("lived"),
      await born("rested"),
    ] as const;
    for (const [type, payload] of [
      [
        "SetClockPolicy",
        {
          schemaVersion: 1,
          simulationMillisecondsPerWallMillisecond: 60,
          catchUpCapMs: 86_400_000n,
        },
      ],
      ["ResumeWorld", { schemaVersion: 1 }],
    ] as const)
      await executeWorldCommand(
        {
          ...commandRequest(town, { ...advanceCommand(town.world, type, 0n, null), type, payload }),
          clockCommand: decodeClockCommand(type, payload),
          trustedWallTime: () => BigInt(Date.now()),
        },
        { journal: new PostgreSqlWorldCommandJournal(client), behavior: town.behavior },
      );
    const owner = new PostgreSqlCommandOwner(client);
    /** Every alarm that falls due by `minutes` of wall time after the world's clock started. */
    const until = async (played: ProvisionedPartition, minutes: bigint) => {
      const { policy } = (await owner.reader.clockOwner(scopeOf(played)))!;
      const wall = policy.wallAnchor + minutes * MINUTE;
      for (let status = ""; status !== "idle"; ) {
        ({ status } = await owner.advanceClock(scopeOf(played), wall));
        expect(status).not.toBe("refused");
      }
    };
    for (const played of [lived, rested]) {
      await owner.followClock(scopeOf(played), scopeOf(town));
      // A repeated start leaves the clock as it is.
      await owner.followClock(scopeOf(played), scopeOf(town));
      expect((await owner.reader.clockOwner(scopeOf(played)))!.policy).toMatchObject({
        version: 2n,
        running: true,
        simulationMillisecondsPerWallMillisecond: 60,
      });
    }
    for (let minutes = 1n; minutes <= 24n; minutes += 1n) await until(lived, minutes);
    await until(rested, 24n);
    const told = async ({ partition }: ProvisionedPartition) =>
      fingerprint(
        await truth(
          `SELECT (SELECT jsonb_agg(jsonb_build_array(e.event_type, e.simulation_time, e.payload)
                     ORDER BY e.partition_sequence)
                     FROM clockgrove.events e WHERE e.world_id = '${partition.target.worldId}'
                      AND e.event_type NOT LIKE ALL ('{World%,ClockPolicyChanged}'))::text || E'\\n' || concat_ws(' ', s.simulation_time, s.revision, s.document)
             FROM clockgrove.partition_states s WHERE s.world_id = '${partition.target.worldId}'`,
        ),
        TOWN,
        "no case",
      );
    const story = await told(lived);
    expect(story.length).toBeGreaterThan(1000);
    expect(await told(rested)).toBe(story);
  });
}, 60_000);

it("lets only a private world nobody has been in for an hour rest", async () => {
  const world = await testWorld();
  const truth = truthOf(cluster.fixture);
  await withClient(cluster.fixture.environment, async (client: PostgreSqlClient) => {
    const born = await start(client, packBirth(world), "resting", "person-2");
    const played = scopeOf(await partitionOf(cluster.fixture, world, born));
    const owner = new PostgreSqlCommandOwner(client);
    expect(await owner.unattended(played)).toBe(false);
    await truth(
      `SET session_replication_role = replica;
       UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '61 minutes'
        WHERE world_id = '${born.worldId}';
       UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '61 minutes'
        WHERE world_id = '${born.worldId}'`,
    );
    expect(await owner.unattended(played)).toBe(true);
    await truth(`DELETE FROM clockgrove_birth.kept_worlds WHERE world_id = '${born.worldId}'`);
    expect(await owner.unattended(played)).toBeNull();
  });
}, 60_000);

it("rests while each game with turns waits on a sealed round, and not for an ordered turn", async () => {
  const talk = { id: "talk", rule: "ordered", end: { count: 1 } };
  const game = roundsGame("beacon.lamp", { lengthMs: 1, deadlineMs: 1 }, [talk]);
  const source = await lighthouseSource((policy) => ({ ...policy, games: [game] }));
  const world = (await packWorld(source as never)) as Awaited<ReturnType<typeof testWorld>>;
  const truth = truthOf(cluster.fixture);
  await withClient(cluster.fixture.environment, async (client: PostgreSqlClient) => {
    const born = await start(client, packBirth(world), "rounds", "person-4");
    const played = scopeOf(await partitionOf(cluster.fixture, world, born));
    const at = `'${played.tenantId}', '${born.worldId}', '${born.timelineId}', 'person-4'`;
    await truth(
      `SET session_replication_role = replica;
       UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '61 minutes'
        WHERE world_id = '${born.worldId}';
       UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '61 minutes'
        WHERE world_id = '${born.worldId}';
       INSERT INTO clockgrove.member_news VALUES (${at}, 1, '{"on":true,"kinds":["turn"],"limit":3}');
       INSERT INTO clockgrove.member_news_places (tenant_id, world_id, timeline_id, principal_id, space_id, looked_through)
        VALUES (${at}, '${played.spaceId}', 0)`,
    );
    const owner = new PostgreSqlCommandOwner(client);
    const rests = async (turns: object[]) => {
      const open = turns.map((turn) => ({ game: "valleys", turn }));
      const document = JSON.stringify(
        encodeCanonicalNode({ header: { state: { games: { open } } } }),
      );
      await truth(
        `SET session_replication_role = replica;
         UPDATE clockgrove.partition_states SET document = '${document}' WHERE world_id = '${born.worldId}'`,
      );
      return owner.unattended(played);
    };
    const [round, talk] = [{ phase: "night", waits: true }, { phase: "talk" }];
    expect(await rests([])).toBe(false);
    expect(await rests([talk])).toBe(false);
    expect(await rests([round, talk])).toBe(false);
    expect(await rests([round])).toBe(true);
    // Other news that time brings keeps it awake in a round too.
    await truth(
      `SET session_replication_role = replica;
       UPDATE clockgrove.member_news SET agreement = jsonb_set(agreement, '{kinds}', '["turn","claim"]')
        WHERE world_id = '${born.worldId}'`,
    );
    expect(await rests([round])).toBe(false);
  });
}, 60_000);

it("stays awake for a sealed round that the world itself may open", () => {
  const phases = [{ id: "night", rule: "sealed" }];
  const declared = (start: object) => [{ id: "storm", start, turns: { phases } }] as never;
  const weather = { on: "event", type: "weather.transitioned" };
  expect(roundsWait(declared(weather), [])).toBe(false);
  expect(
    roundsWait(declared(weather), [
      { game: "storm", turn: { phase: "night", waits: true } } as never,
    ]),
  ).toBe(true);
  // Players alone start this one, and whoever does is there.
  expect(roundsWait(declared({ on: "players" }), [])).toBe(true);
});

it("wakes a world whose time moves with play for all an act left to live through", async () => {
  const world = await testWorld();
  const truth = truthOf(cluster.fixture);
  await withClient(cluster.fixture.environment, async (client: PostgreSqlClient) => {
    const born = await start(client, packBirth(world), "played", "person-3");
    const played = scopeOf(await partitionOf(cluster.fixture, world, born));
    const owner = new PostgreSqlCommandOwner(client);
    // What the birth itself left due is done first.
    await owner.advanceBy(played, { spanMs: 1n });
    const { policy, simulationTime, nextDueAt } = (await owner.reader.clockOwner(played))!;
    /** The plan of an owner that finds the clock `ahead` of the world, as after a restart. */
    const planned = async (ahead: bigint) => {
      const clock = {
        ...policy,
        running: true,
        time: "play",
        simulationAnchor: simulationTime + ahead,
      };
      const stored = JSON.stringify(encodeCanonicalNode(clock));
      // The journal is the truth of a clock, and its projection equals it.
      await truth(
        `SET session_replication_role = replica;
         INSERT INTO clockgrove.events OVERRIDING SYSTEM VALUE SELECT (jsonb_populate_record(last, jsonb_build_object(
           'event_id', gen_random_uuid(), 'partition_sequence', last.partition_sequence + 1,
           'stream_sequence', (SELECT max(stream_sequence) + 1 FROM clockgrove.events),
           'journal_position', (SELECT max(journal_position) + 1 FROM clockgrove.events),
           'event_type', 'ClockPolicyChanged', 'payload', jsonb_build_object('clockPolicy', '${stored}'::jsonb)))).*
           FROM clockgrove.events AS last WHERE last.world_id = '${born.worldId}'
           ORDER BY last.partition_sequence DESC LIMIT 1;
         UPDATE clockgrove.partition_states SET clock_policy = '${stored}' WHERE world_id = '${born.worldId}'`,
      );
      return owner.clockAlarmPlan(played);
    };
    // The stretch ends before anything is due, so no deadline would wake it.
    expect(nextDueAt === null || nextDueAt > simulationTime + 1n).toBe(true);
    expect(await planned(1n)).toMatchObject({ played: true, nextAlarmAt: expect.any(Number) });
    expect(await planned(0n)).toMatchObject({ played: true, nextAlarmAt: null });
  });
}, 60_000);
