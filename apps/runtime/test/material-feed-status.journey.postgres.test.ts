// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Installed materiality policy ranks and groups authorized PostgreSQL HTTP feed events
//   with exact citations and stable bytes.
import { createHash } from "node:crypto";
import { executeWorldCommand } from "@clockgrove/application";
import { decodeWorldStatus } from "@clockgrove/contracts";
import { PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlWorldStatusReader } from "../src/observation.js";
import { RuntimeWorker } from "../src/worker.js";
import { livingHallAuthentication } from "./living-hall-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("applies the installed materiality policy over authorized HTTP feed groups deterministically", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const base = (await testWorld("fixture/reference")).source;
    const bytes = encodeResource({
      type: "clockgrove.materiality-policy",
      weights: {
        semanticImportance: 0,
        relationshipRelevance: 0,
        memberRelevance: 0,
        novelty: 0,
        consequence: 1,
        unresolvedPromises: 0,
        lifecycle: 0,
        safety: 0,
        currentInterest: 0,
      },
    });
    const path = "policies/materiality.json";
    const manifest = base.manifest as { policies: readonly unknown[] };
    const packed = await packWorld({
      ...base,
      manifest: {
        ...manifest,
        policies: [
          ...manifest.policies,
          {
            id: "fixture.materiality",
            version: 1,
            path,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ],
      },
      resources: { ...base.resources, [path]: bytes },
    });
    if (!packed.behavior) throw new Error("fixture requires behavior");
    const world = { ...packed, behavior: packed.behavior };
    const provisioned = await provisionTestWorld(fixture, world, "principal-ranked-feed");
    const auth = livingHallAuthentication(provisioned);
    const sql = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const reader = new PostgreSqlWorldStatusReader(client);
      const worker = new RuntimeWorker(auth.authenticator, {
        getSpace: () => {
          throw new Error("feed read cannot route commands");
        },
        observation: {
          observe: async () => {
            throw new Error("no scene read");
          },
          status: (scope, context) => reader.read(scope, context),
        },
      });
      const read = async () => {
        const response = await worker.fetch(
          new Request("http://local.test/v1/runtime/world-status", {
            method: "POST",
            headers: { authorization: "Bearer hall-inspect", "content-type": "application/json" },
            body: JSON.stringify({ version: 1, ...auth.scope }),
          }),
        );
        expect(response.status).toBe(200);
        return response.text();
      };
      const run = async (key: string, type: string, payload: object) => {
        const result = await executeWorldCommand(
          commandRequest(provisioned, {
            ...advanceCommand(
              world,
              key,
              0n,
              BigInt(await sql("SELECT revision::text FROM clockgrove.partition_states")),
            ),
            type,
            payload,
          }),
          { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
        );
        expect(
          result.outcome,
          `${key}: ${JSON.stringify(result.value, (_, value) => (typeof value === "bigint" ? value.toString() : value))}`,
        ).toBe("committed");
      };
      await run("ranked-weather", "world.weather.set", { schemaVersion: 2, rainIntensity: 1000 });
      for (const key of ["ranked-transfer-a", "ranked-transfer-b"])
        await run(key, "resource.transfer", {
          schemaVersion: 1,
          fromObjectId: "fixture.household-water",
          toObjectId: "fixture.water-bowl",
          kind: "water",
          quantity: 1,
        });
      for (const [key, coordinates] of [
        ["ranked-walk-a", [33000n, 13000n]],
        ["ranked-walk-b", [15000n, 8000n]],
      ] as const)
        await run(key, "movement.start", {
          schemaVersion: 1,
          objectId: "fixture.keeper",
          destination: {
            kind: "pose",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates },
          },
          unitsPerSecond: 1000n,
        });
      const body = await read();
      expect(await read()).toBe(body);
      const feed = decodeWorldStatus(JSON.parse(body)).feed;
      const groups = feed.filter(
        (item) => item.objectId === "fixture.water-bowl" || item.objectId === "fixture.keeper",
      );
      expect(groups.map(({ category, text }) => [category, text])).toEqual([
        ["resource", "Water moved from fixture.household-water to fixture.water-bowl."],
        ["movement", "fixture.keeper arrived."],
        ["movement", "fixture.keeper went through fixture.fence-gate."],
      ]);
      for (const [group, type] of [
        [groups[0]!, "resource.transferred"],
        [groups[1]!, "movement.completed"],
      ] as const) {
        const ids = JSON.parse(
          await sql(
            `SELECT json_agg(event_id ORDER BY partition_sequence DESC)::text FROM clockgrove.events WHERE event_type='${type}' AND command_id LIKE 'ranked-%'`,
          ),
        );
        expect(ids).toHaveLength(2);
        expect(group.sourceEventIds).toEqual(ids);
        expect(group.id).toBe(ids[0]);
      }
      expect(groups[0]!.simTimeMs < groups[1]!.simTimeMs).toBe(true);
      const weather = feed.filter((item) => item.category === "weather");
      expect(weather.map((item) => item.text)).toContain("It is raining.");
      const hidden = weather[0]!.id;
      // Fixture-only privacy attack: even a feed-worthy row above the narrowed ceiling is absent.
      await sql(
        `UPDATE clockgrove.events SET privacy_class='private_cognition' WHERE event_id='${hidden}'`,
      );
      const narrowed = await read();
      expect(narrowed).not.toContain(hidden);
      expect(
        decodeWorldStatus(JSON.parse(narrowed)).feed.flatMap((item) => item.sourceEventIds),
      ).not.toContain(hidden);
    });
  });
});
