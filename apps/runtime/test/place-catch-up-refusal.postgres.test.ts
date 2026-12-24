// test-tier: 0
// test-seconds: 6
// test-claim: An act a place's memory finds too far behind is refused only once the due steps the
//   refusal stands on are written, and is decided on committed rows when another writer had already
//   caught the place up.
import { decodeClockCommand, executeWorldCommand } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlPlaceJournal, PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner, WorldCatchingUpError } from "../src/world-commands.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

type PlaceClock = {
  withEarnedClock<T>(
    scope: Parameters<PostgreSqlPlaceJournal["clockFacts"]>[0],
    wallTime: () => bigint,
    ownerGeneration: bigint,
    correlationId: undefined,
    place: { journal: PostgreSqlPlaceJournal },
    act: (run: Readonly<{ earned?: bigint; policyVersion: bigint }> | undefined) => Promise<T>,
  ): Promise<T>;
};

it("refuses an act as catching up only with its due steps written, and never for a place another writer caught up", async () => {
  const world = await testWorld();
  const WALL = 1_700_000_000_000n;
  const behind = WALL + 1_800_000n;
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const provisioned = await provisionTestWorld(fixture, world, "principal-place");
    const { target, route } = provisioned.partition;
    const scope = { ...target, spaceId: route.spaceId };
    const steps = async () =>
      Number(
        await truthOf(fixture)(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:advance:%'",
        ),
      );
    await withClient(fixture.environment, (elsewhere) =>
      withClient(fixture.environment, async (client) => {
        const writer = new PostgreSqlCommandOwner(elsewhere);
        const generation = await writer.claimClockOwner(
          scope,
          "owner-a",
          await writer.clockOwnerGeneration(scope),
        );
        for (const [type, payload] of [
          [
            "SetClockPolicy",
            {
              schemaVersion: 1,
              simulationMillisecondsPerWallMillisecond: 1,
              catchUpCapMs: 31_536_000_000n,
            },
          ],
          ["ResumeWorld", { schemaVersion: 1 }],
        ] as const) {
          const command = { ...advanceCommand(world, `behind-${type}`, 0n, null), type, payload };
          await executeWorldCommand(
            {
              ...commandRequest(provisioned, command),
              clockCommand: decodeClockCommand(type, payload),
              trustedWallTime: () => WALL,
            },
            {
              journal: new PostgreSqlWorldCommandJournal(elsewhere),
              behavior: provisioned.behavior,
            },
          );
        }
        const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: generation });
        const owner = new PostgreSqlCommandOwner(client) as unknown as PlaceClock;
        const act = (key: string, wall: bigint) => {
          const request = commandRequest(provisioned, {
            ...advanceCommand(world, key, 0n, null),
            commandId: decodeOpaqueId(key, "CommandId"),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 5000 },
          });
          return owner.withEarnedClock(
            scope,
            () => wall,
            generation,
            undefined,
            { journal },
            (run) =>
              executeWorldCommand(
                run?.earned === undefined ? request : { ...request, runAt: run.earned },
                {
                  journal: journal.forAct({}, run?.policyVersion),
                  behavior: provisioned.behavior,
                },
              ),
          );
        };
        expect((await act("behind-loads", WALL)).value).toMatchObject({ status: "committed" });

        const before = await steps();
        await expect(act("behind-refused", behind)).rejects.toThrow(WorldCatchingUpError);
        expect(journal.idle).toBe(true);
        const refusedAfter = await steps();
        expect(refusedAfter).toBeGreaterThan(before);

        // Another writer catches the place up behind this memory, which still finds it far behind.
        while ((await writer.advanceClock(scope, behind)).commands.length > 0);
        expect(await steps()).toBeGreaterThan(refusedAfter + 8);
        expect((await act("behind-caught-up", behind)).value).toMatchObject({
          status: "committed",
        });
      }),
    );
  });
});
