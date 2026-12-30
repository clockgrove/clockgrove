// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1
// test-claim: A place without actors wakes for material exposure and schedules the next interval.
import { advanceDueWork, executeWorldCommand } from "@clockgrove/application";
import {
  PostgreSqlDueWorkReader,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import type { Json } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildSectionHallSource } from "../../../packages/simulator/test/fixtures/section-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  withClient,
} from "./world-fixture.js";

it("wakes an actorless place for exposure and renews its material deadline", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const packed = await packWorld(
      await buildSectionHallSource({
        edit: ({ docs, manifest }) => {
          const policy = (docs["policies/behavior.json"] as Json).policy;
          delete policy.lifecycle;
          delete policy.utility;
          delete policy.wellbeing;
          for (const id of ["parent", "child"]) {
            manifest.actors = manifest.actors.filter((entry: Json) => entry.id !== `sec.${id}`);
            delete docs[`actors/${id}.json`];
          }
          manifest.cognitiveSeeds = [];
          for (const name of ["first", "second", "other"]) delete docs[`cognition/${name}.json`];
          const path = "policies/visitors.json";
          manifest.policies.push({ id: "sec.visitors", version: 1, path });
          docs[path] = {
            type: "clockgrove.visitor-policy",
            schemaVersion: 1,
            entrySpaceId: "sec.hall",
            spaces: [{ id: "sec.hall", name: "Hall", description: "An open hall.", exits: [] }],
            entities: [{ id: "sec.crate", name: "Crate", description: "A linen crate." }],
          };
          manifest.facts = [
            { subject: "sec.crate", fact: "material", value: "linen", status: "confirmed" },
          ];
          manifest.elementClasses = [{ material: "linen", class: "cloth", status: "confirmed" }];
        },
      }),
    );
    if (!packed.behavior) throw new Error("behavior required");
    const world = { ...packed, behavior: packed.behavior };
    expect(world.birth.schedules).toHaveLength(0);
    const provisioned = await provisionTestWorld(fixture, world, "principal-material-wake");
    const { authorization, partition, behavior } = provisioned;
    const scope = { ...partition.target, ...partition.route };
    await withClient(fixture.environment, async (client) => {
      const dueWork = new PostgreSqlDueWorkReader(client);
      const owner = new PostgreSqlCommandOwner(client);
      const generation = await owner.claimClockOwner(
        scope,
        "materials",
        await owner.clockOwnerGeneration(scope),
      );
      const place = new PostgreSqlPlaceJournal(client, { ownerGeneration: generation });
      await executeWorldCommand(
        commandRequest(provisioned, {
          ...advanceCommand(world, "rain", 100000n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 10000 },
        }),
        { journal: place, behavior },
      );
      expect(place.clockFacts(scope)?.nextDueAt).toBe(160000n);
      expect((await dueWork.pendingWork(authorization, scope))?.nextDueAt).toBe(160000n);
      const result = await advanceDueWork(
        { ...partition, through: 160000n },
        { behavior, journal: new PostgreSqlWorldCommandJournal(client), dueWork },
      );
      expect(result.status).toBe("advanced");
      const reader = new PostgreSqlWorldOwnerReader(client);
      expect((await reader.clockOwner(scope))?.nextDueAt).toBe(220000n);
      expect(
        (await reader.hydrate(authorization, scope)).document.state.elements?.integratedAt,
      ).toBe(160000n);
    });
  });
});
