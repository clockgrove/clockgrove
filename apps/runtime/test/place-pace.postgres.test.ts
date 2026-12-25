// test-tier: 0
// test-seconds: 20
// test-claim: A place that falls more than 2 s behind runs its own time slower than the world's clock, by recorded clock events, then makes it up and has lost nothing; a place beside it is untouched, and an act crossing between them is recorded at the destination's present; those there are told in words and in data; and an overloaded owner slows by itself, does or refuses each act with a time to retry, and drops none
import {
  decodeCanonicalNode,
  decodeClockCommand,
  executeWorldCommand,
} from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type PostgreSqlClient,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { afterEach, expect, it, vi } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { readGuestPerceptions } from "../src/guest-perceptions.js";
import type { RuntimeStateView } from "../src/inspector.js";
import { PostgreSqlWorldStatusReader } from "../src/observation.js";
import { PlacePacer } from "../src/place-pace.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { openTown, packBirth, partitionOf, start } from "./kept-world-fixture.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import {
  advanceCommand,
  commandCounts,
  commandRequest,
  type DatabaseFixture,
  type ProvisionedPartition,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/place-pace.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
const WALL = 1_700_000_000_000;
/** Puts the runtime's wall clock at `seconds` after `WALL`. */
const at = (seconds: number) => {
  vi.setSystemTime(WALL + seconds * 1000);
  return BigInt(WALL + seconds * 1000);
};
afterEach(() => vi.useRealTimers());

const scopeOf = ({ partition }: ProvisionedPartition) => ({
  ...partition.target,
  spaceId: partition.route.spaceId,
});

/** Sets a world's clock going at `speed`, at the wall time it is. */
async function startClock(client: PostgreSqlClient, played: ProvisionedPartition, speed: number) {
  for (const [type, payload] of [
    [
      "SetClockPolicy",
      {
        schemaVersion: 1,
        simulationMillisecondsPerWallMillisecond: speed,
        catchUpCapMs: 86_400_000n,
        slowestSpeedPercent: 25,
      },
    ],
    ["ResumeWorld", { schemaVersion: 1 }],
  ] as const)
    await executeWorldCommand(
      {
        ...commandRequest(played, {
          ...advanceCommand(played.world, `start-${type}`, 0n, null),
          type,
          payload,
        }),
        clockCommand: decodeClockCommand(type, payload),
        trustedWallTime: () => BigInt(Date.now()),
      },
      { journal: new PostgreSqlWorldCommandJournal(client), behavior: played.behavior },
    );
}

it.skipIf(!parent)(
  "slows the place that is behind and no other, by recorded events, and makes the time up with nothing lost",
  async () => {
    const world = await testWorld();
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await openTown(fixture, 5);
      const truth = truthOf(fixture);
      await withClient(fixture.environment, async (client: PostgreSqlClient) => {
        const pack = packBirth(world);
        const born = async (name: string) =>
          partitionOf(fixture, world, await start(client, pack, name));
        const [town, busy, calm] = [await born("town"), await born("busy"), await born("calm")];
        // One simulated minute, and so one due step, for every second.
        await startClock(client, town, 60);
        const owner = new PostgreSqlCommandOwner(client);
        const generations = new Map<ProvisionedPartition, bigint>();
        for (const place of [busy, calm]) {
          await owner.followClock(scopeOf(place), scopeOf(town));
          generations.set(
            place,
            await owner.claimClockOwner(
              scopeOf(place),
              "owner",
              await owner.clockOwnerGeneration(scopeOf(place)),
            ),
          );
        }
        const clockOf = async (place: ProvisionedPartition) =>
          (await owner.reader.clockOwner(scopeOf(place)))!;
        const pacers = new Map([busy, calm].map((place) => [place, new PlacePacer()] as const));
        /** What a place's owner does at an alarm: looks at its pace, and records a change. */
        const look = async (place: ProvisionedPartition, seconds: number) => {
          const wall = at(seconds);
          const facts = await clockOf(place);
          const change = pacers.get(place)!.look(facts, 0, wall);
          if (change === undefined) return undefined;
          await owner.setPlaceSpeed(scopeOf(place), facts, change, generations.get(place)!);
          return change;
        };
        const work = async (place: ProvisionedPartition, seconds: number) => {
          while ((await owner.advanceClock(scopeOf(place), at(seconds))).commands.length > 0);
        };
        const simulated = async (place: ProvisionedPartition) =>
          (await clockOf(place)).simulationTime;

        // The world begins at 100,000 ms with work due. Ten seconds of it undone, and still so two
        // seconds later.
        expect(await look(busy, 10)).toBeUndefined();
        expect(await look(busy, 12)).toEqual({
          speedPercent: 50,
          placeTime: 100_000n,
          behindMs: 12_000,
        });
        await work(calm, 12);
        expect(await look(calm, 12)).toBeUndefined();
        expect((await clockOf(calm)).policy).toMatchObject({
          version: 2n,
          slowestSpeedPercent: 25,
        });
        expect((await clockOf(calm)).policy).not.toHaveProperty("pace");
        expect(await simulated(calm)).toBe(820_000n);
        await work(busy, 14);
        expect(await simulated(busy)).toBe(160_000n);

        // Five seconds of keeping up earns the world's speed, five more the speed that catches up.
        const speeds: unknown[] = [];
        for (let second = 14; second <= 88; second += 1) {
          await work(busy, second);
          const change = await look(busy, second);
          if (change) speeds.push([second, change.speedPercent, change.placeTime]);
        }
        expect(speeds).toEqual([
          [19, 100, 310_000n],
          [24, 125, 610_000n],
          [86, 100, 5_260_000n],
        ]);
        await work(calm, 88);
        expect(await simulated(busy)).toBe(5_340_000n);
        const { policy } = await clockOf(busy);
        expect(policy).not.toHaveProperty("pace");
        expect(policy.slowed).toEqual({ times: 1n, wallMs: 7_000n, since: BigInt(WALL + 12_000) });

        // Every change is in the journal whole, so replay reads the times and not the clock.
        const recorded = JSON.parse(
          await truth(
            `SELECT jsonb_agg(payload ORDER BY partition_sequence)::text FROM clockgrove.events
              WHERE world_id = '${busy.partition.target.worldId}' AND event_type = 'ClockPolicyChanged'
                AND payload->>'reason' = 'SetPlaceSpeed'`,
          ),
        ) as { clockPolicy: Parameters<typeof decodeCanonicalNode>[0] }[];
        expect(recorded).toHaveLength(4);
        expect(decodeCanonicalNode(recorded[3]!.clockPolicy)).toEqual(policy);
        const lived = ({ partition }: ProvisionedPartition) =>
          truth(
            `SELECT count(*) || jsonb_agg(jsonb_build_array(event_type, simulation_time) ORDER BY partition_sequence)::text
               FROM clockgrove.events WHERE world_id = '${partition.target.worldId}'
                AND event_type <> 'ClockPolicyChanged'`,
          );
        expect(await lived(busy)).toBe(await lived(calm));

        // Two places at different times: an act in each is recorded at that place's own present.
        await look(busy, 100);
        expect(await look(busy, 102)).toMatchObject({ speedPercent: 50, placeTime: 5_400_000n });
        await work(calm, 104);
        const arrive = async (place: ProvisionedPartition, key: string) => {
          const wall = at(104);
          const command = {
            ...advanceCommand(place.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 5000 },
          };
          const acts = owner as unknown as {
            withEarnedClock<T>(
              ...given: [
                scope: ReturnType<typeof scopeOf>,
                wallTime: () => bigint,
                ownerGeneration: bigint,
                correlationId: undefined,
                place: undefined,
                act: (run: { readonly earned?: bigint } | undefined) => Promise<T>,
              ]
            ): Promise<T>;
          };
          await acts.withEarnedClock(
            scopeOf(place),
            () => wall,
            generations.get(place)!,
            undefined,
            undefined,
            (run) =>
              executeWorldCommand(
                {
                  ...commandRequest(place, command),
                  ...(run?.earned === undefined ? {} : { runAt: run.earned }),
                },
                { journal: new PostgreSqlWorldCommandJournal(client), behavior: place.behavior },
              ),
          );
          return truth(
            `SELECT DISTINCT simulation_time::text FROM clockgrove.events WHERE command_id = '${command.commandId}'`,
          );
        };
        expect(await arrive(busy, "into-busy")).toBe("5460000");
        expect(await arrive(calm, "into-calm")).toBe("6340000");
      });
    });
  },
  120_000,
);

it.skipIf(!parent)(
  "tells everyone in the place in plain words, and gives a look and the world's status the speed",
  async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { submit, target, route, identity, authorization, provisioned } = await visitorFixture(
        fixture,
        "dark",
      );
      const scope = { ...target, spaceId: route.spaceId };
      const context = constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...identity,
        ...testPlayerCaller,
        roles: ["member", "world-guest"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "pace",
        requestId: "pace",
        codeVersion: "test",
        protocolVersion: 1,
      });
      await submit("join");
      await withClient(fixture.environment, async (client: PostgreSqlClient) => {
        await startClock(client, provisioned, 1);
        const owner = new PostgreSqlCommandOwner(client);
        const generation = await owner.claimClockOwner(
          scope,
          "owner",
          await owner.clockOwnerGeneration(scope),
        );
        const seen = async () => {
          const { perceived } = await readGuestPerceptions(
            client,
            new PostgreSqlWorldOwnerReader(client),
            undefined,
            scope,
            context,
          );
          const { pace } = (await owner.look(scope, context)) as { pace?: unknown };
          const { clock } = await new PostgreSqlWorldStatusReader(client).read(scope, context);
          return { perceived, pace, status: clock.placeSpeedPercent };
        };
        const speed = async (seconds: number, speedPercent: number) => {
          at(seconds);
          const facts = (await owner.reader.clockOwner(scope))!;
          const change = { speedPercent, placeTime: facts.simulationTime };
          await owner.setPlaceSpeed(scope, facts, change, generation);
        };
        await seen();
        await speed(10, 50);
        const slow =
          "So much is happening here that time runs slowly for everyone, at about 50% of its usual speed.";
        expect(await seen()).toEqual({
          perceived: [slow],
          pace: { speedPercent: 50, says: slow },
          status: 50,
        });
        await speed(20, 100);
        expect(await seen()).toEqual({
          perceived: ["Time here runs at its usual speed again."],
          pace: undefined,
          status: undefined,
        });
      });
    });
  },
  120_000,
);

it.skipIf(!parent)(
  "owns the native process and PostgreSQL",
  () => runNativeWorldOwnerProcess(FILE),
  210_000,
);

it.skipIf(parent)(
  "slows by itself when overloaded, does or refuses every act, and at the slowest speed says when to retry",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const { world, sql, scope } = owner;
      const send = (key: string, type: string, payload: unknown) => {
        const command: CommandEnvelope<string, unknown> = {
          ...advanceCommand(world, key, 0n, null),
          type,
          payload,
        };
        return owner.submit(command);
      };
      // A thousand due steps a second at the world's speed: more than any owner can run.
      const allow = (key: string, slowestSpeedPercent: number) =>
        send(key, "SetClockPolicy", {
          schemaVersion: 1,
          simulationMillisecondsPerWallMillisecond: 60_000,
          catchUpCapMs: 86_400_000n,
          slowestSpeedPercent,
        });
      const rain = (key: string) =>
        send(key, "world.weather.set", { schemaVersion: 2, rainIntensity: 5000 });
      await sql(
        "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-inspect')",
      );
      const clock = async () => {
        const { body } = await owner.request("/v1/runtime/runtime-state", {
          schemaVersion: 1,
          ...scope,
        });
        return (decodeCanonicalNode(canonicalResponse(body)) as RuntimeStateView).clock.value;
      };

      // Nobody acts, and it slows.
      expect((await allow("half", 50)).status).toBe(200);
      expect((await send("resume", "ResumeWorld", { schemaVersion: 1 })).status).toBe(200);
      await expect
        .poll(async () => (await clock()).placeSpeedPercent, { timeout: 30_000 })
        .toBe(50);
      expect(await clock()).toMatchObject({ slowestSpeedPercent: 50, slowed: { times: 1n } });

      // At the slowest speed every act sent is done, or refused with nothing run and a time to retry.
      const answers = new Map<string, Awaited<ReturnType<typeof rain>>>();
      await expect
        .poll(
          async () => {
            const key = `act-${answers.size}`;
            const answer = await rain(key);
            answers.set(key, answer);
            return (answer.body as { error?: string }).error;
          },
          { timeout: 30_000 },
        )
        .toBe("place_overloaded");
      const [refused, answer] = [...answers].at(-1)!;
      expect(answer).toEqual({
        status: 503,
        body: { error: "place_overloaded", retryAfterSeconds: expect.any(Number) },
      });
      const { retryAfterSeconds } = answer.body as { retryAfterSeconds: number };
      expect(retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(retryAfterSeconds).toBeLessThanOrEqual(30);
      expect(await commandCounts(sql, refused)).toBe("0|0|0");

      // Its owner lets time run slower, and the same act is then done, once.
      expect((await allow("hundredth", 1)).status).toBe(200);
      await expect.poll(async () => (await rain(refused)).status, { timeout: 30_000 }).toBe(200);
      for (const key of answers.keys()) {
        expect((await rain(key)).status).toBe(200);
        expect(await commandCounts(sql, key)).toMatch(/^1\|1\|/);
      }
      const { placeSpeedPercent, slowed } = await clock();
      expect(placeSpeedPercent).toBeLessThan(50);
      expect(slowed).toMatchObject({ times: 1n, since: expect.any(BigInt) });
      expect(slowed.wallMs).toBeGreaterThan(0n);
    });
  },
  120_000,
);
