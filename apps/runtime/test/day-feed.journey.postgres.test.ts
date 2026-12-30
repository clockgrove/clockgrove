// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A past in-world day's ranked public PostgreSQL HTTP feed cites that day's events,
//   stays stable and refuses unreached days and dayless worlds.
import { executeWorldCommand, type PartitionScope } from "@clockgrove/application";
import { decodeWorldDayFeed } from "@clockgrove/contracts";
import { WORLD_FEED_EVENT_TYPES } from "@clockgrove/domain";
import {
  PostgreSqlObjectHistoryReader,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { rewriteFixture } from "../local/showcase.js";
import { PostgreSqlWorldStatusReader } from "../src/observation.js";
import { RuntimeWorker } from "../src/worker.js";
import { livingHallAuthentication } from "./living-hall-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  type TestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

type Journey = {
  read: (day: string) => Promise<readonly [number, string]>;
  run: (key: string, type: string, payload: object, target?: bigint) => Promise<void>;
  sql: (query: string) => Promise<string>;
  window: (from: bigint, to: bigint) => Promise<readonly string[]>;
};

async function journey(
  fixture: DatabaseFixture,
  world: TestWorld,
  principal: string,
  body: (journey: Journey) => Promise<void>,
) {
  const provisioned = await provisionTestWorld(fixture, world, principal);
  const auth = livingHallAuthentication(provisioned);
  const sql = truthOf(fixture);
  return withClient(fixture.environment, async (client) => {
    const reader = new PostgreSqlWorldStatusReader(client);
    const worker = new RuntimeWorker(auth.authenticator, {
      getSpace: () => {
        throw new Error("a day feed read cannot route commands");
      },
      observation: {
        observe: async () => {
          throw new Error("no scene read");
        },
        dayFeed: (scope, day, context) => reader.readDay(scope, day, context),
        status: (scope, context) => reader.read(scope, context),
      },
    });
    const read = async (day: string) => {
      const response = await worker.fetch(
        new Request("http://local.test/v1/runtime/world-day-feed", {
          method: "POST",
          headers: { authorization: "Bearer hall-inspect", "content-type": "application/json" },
          body: JSON.stringify({ version: 1, ...auth.scope, day }),
        }),
      );
      return [response.status, await response.text()] as const;
    };
    const run = async (key: string, type: string, payload: object, target = 0n) => {
      const revision = BigInt(await sql("SELECT revision::text FROM clockgrove.partition_states"));
      const advance = advanceCommand(world, key, target, revision, {
        maxInputs: 1024,
        maxEvents: 4096,
      });
      const result = await executeWorldCommand(
        commandRequest(
          provisioned,
          type === "world.advance" ? advance : { ...advance, type, payload },
        ),
        { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
      );
      expect(result.outcome, key).toBe("committed");
    };
    // The history read under the day feed, over [from, to) at the newest journal row.
    const window = async (from: bigint, to: bigint) => {
      const [partitionId, head] = (
        await sql(
          "SELECT partition_id || ' ' || max(partition_sequence) FROM clockgrove.events GROUP BY partition_id",
        )
      ).split(" ");
      const partition = {
        tenantId: provisioned.partition.target.tenantId,
        timelineId: provisioned.partition.target.timelineId,
        partitionId,
      } as PartitionScope;
      const events = await new PostgreSqlObjectHistoryReader(client).readWindow(
        provisioned.authorization,
        partition,
        BigInt(head as string),
        from,
        to,
        WORLD_FEED_EVENT_TYPES,
        100,
      );
      return events.map((event) => event.eventId as string);
    };
    await body({ read, run, sql, window });
  });
}

const DAY_101 = 8_640_000_000n;
const DAY_102 = 8_726_400_000n;

it("reads a finished, current and future in-world day's ranked public feed deterministically", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    await journey(fixture, world, "principal-day-feed", async ({ read, run, sql, window }) => {
      await run("day-rain", "world.weather.set", { schemaVersion: 2, rainIntensity: 1000 });
      await run("day-water", "resource.transfer", {
        schemaVersion: 1,
        fromObjectId: "fixture.household-water",
        toObjectId: "fixture.water-bowl",
        kind: "water",
        quantity: 1,
      });
      await run("day-advance", "world.advance", {}, DAY_102 + 60_000n);
      await run("day-dry", "world.weather.set", { schemaVersion: 2, rainIntensity: 0 });
      const feedOf = async (day: string) => {
        const [status, body] = await read(day);
        expect(status).toBe(200);
        const decoded = decodeWorldDayFeed(JSON.parse(body));
        expect([decoded.day, decoded.dayLengthMs]).toEqual([day, "86400000"]);
        return [body, decoded.feed] as const;
      };
      const publicIds = async (from: bigint, to: bigint) =>
        JSON.parse(
          await sql(
            `SELECT json_agg(event_id)::text FROM clockgrove.events WHERE privacy_class='public_scene' AND simulation_time >= ${from} AND simulation_time < ${to}`,
          ),
        ) as string[];
      const [day101Ids, day102Ids] = [
        await publicIds(DAY_101, DAY_102),
        await publicIds(DAY_102, DAY_102 * 2n),
      ];
      const [body101, finished] = await feedOf("101");
      expect(finished.map((item) => item.text)).toEqual([
        "fixture.water-bowl collected 1 water from rain; 0 evaporated.",
        "It is now dusk.",
        "Water moved from fixture.household-water to fixture.water-bowl.",
        "Food moved from fixture.household-food to fixture.trash-can.",
        "Food moved from fixture.household-food to fixture.snack-dish.",
        "Food moved from fixture.household-food to fixture.pantry-bin.",
        "Food moved from fixture.household-food to fixture.den-stash.",
        "It is now day.",
        "fixture.dependent arrived.",
        "fixture.keeper chose to stay.",
        "fixture.dependent is looking for shelter at fixture.den.",
        "fixture.companion is looking for shelter at fixture.den.",
        "It is raining.",
      ]);
      for (const item of finished) {
        expect(item.simTimeMs >= DAY_101 && item.simTimeMs < DAY_102).toBe(true);
        for (const id of item.sourceEventIds) expect(day101Ids).toContain(id);
      }
      const cited = (text: string) => finished.find((item) => item.text === text)?.sourceEventIds;
      const transferred = JSON.parse(
        await sql(
          `SELECT json_agg(event_id ORDER BY partition_sequence DESC)::text FROM clockgrove.events WHERE event_type='resource.transferred' AND simulation_time < ${DAY_102} AND (command_id='day-water' OR event_id='day-advance:event:24')`,
        ),
      );
      expect(transferred).toEqual(["day-advance:event:24", "day-water:event:0"]);
      expect(cited("Water moved from fixture.household-water to fixture.water-bowl.")).toEqual(
        transferred,
      );
      expect(cited("It is raining.")).toEqual(
        JSON.parse(
          await sql(
            `SELECT json_agg(event_id)::text FROM clockgrove.events WHERE command_id='day-rain'`,
          ),
        ),
      );
      const [, current] = await feedOf("102");
      expect(current[0]?.text).toBe("It is dry.");
      expect(current[0]?.sourceEventIds).toEqual(["day-dry:event:0"]);
      for (const id of current.flatMap((item) => item.sourceEventIds)) {
        expect(day102Ids).toContain(id);
        expect(day101Ids).not.toContain(id);
      }
      // The final representable day ends past PostgreSQL's bigint; its window still reads.
      const beyondBigint = 9_223_372_036_915_200_000n;
      expect(await window(DAY_102, beyondBigint)).toEqual(await window(DAY_102, DAY_102 * 2n));
      expect(await window(DAY_102, beyondBigint)).toContain("day-dry:event:0");
      expect(await read("103")).toEqual([409, JSON.stringify({ error: "day_not_reached" })]);
      expect((await read("0"))[0]).toBe(400);
      expect((await feedOf("101"))[0]).toBe(body101);
      await run("day-later", "world.weather.set", { schemaVersion: 2, rainIntensity: 5000 });
      expect((await feedOf("102"))[1][0]?.sourceEventIds).toEqual(["day-later:event:0"]);
      expect((await feedOf("101"))[1]).toEqual(finished);
      // Fixture-only privacy attack: even a feed-worthy row above the narrowed ceiling is absent.
      await sql(
        `UPDATE clockgrove.events SET privacy_class='private_cognition' WHERE event_id='day-rain:event:0'`,
      );
      const [narrowed, hidden] = await feedOf("101");
      expect(narrowed).not.toContain("day-rain:event:0");
      expect(hidden.map((item) => item.text)).not.toContain("It is raining.");
    });
  });
}, 120_000);

it("refuses a day feed for a world whose behaviour policy has no day length", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const base = (await testWorld("fixture")).source;
    const source = rewriteFixture(
      { ...base, dependencyArtifacts: [] },
      {
        base: "fixture",
        expectedSeedProjectionHash:
          "ccccb6eb717537522c829d297f5c4b4fb9a1ab6ea116c01e243f5521a93fb8e0",
        rewrites: {
          "policies/behavior.json": (resource) => {
            // Wellbeing requires an environment and utility requires wellbeing, so all three go.
            const {
              environment: _,
              wellbeing: __,
              utility: ___,
              ...policy
            } = (resource as { policy: Record<string, unknown> }).policy;
            return { ...(resource as object), policy };
          },
        },
      },
    );
    // Scripted cognition needs the utility policy removed above.
    source.manifest.cognitiveSeeds = [];
    delete source.resources["cognition/memory.json"];
    const packed = await packWorld({ ...source, dependencyArtifacts: [] });
    if (!packed.behavior) throw new Error("fixture requires behavior");
    const world = { ...packed, behavior: packed.behavior };
    expect(world.behavior.policy.environment).toBeUndefined();
    await journey(fixture, world, "principal-dayless", async ({ read }) => {
      expect(await read("1")).toEqual([409, JSON.stringify({ error: "no_day_length" })]);
    });
  });
}, 120_000);
