import { sha256Hex } from "@clockgrove/kernel";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import {
  buildWorldPack,
  compilePinnedWorldPackUpgrade,
  encodeResource,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { advanceCommand, testWorld } from "./world-fixture.js";
import { authoringBranches, authoringIntent, rainSeed } from "./world-owner/authoring.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it(
  "previews a content-pinned pack migration and displays its current live semantic conflict",
  promotionJourney(
    "fixture/reference",
    "pinned-pack-upgrade",
    async ({ owner, db, initial, live, state }) => {
      const { author, scope, common, catalog, head } = initial;
      const published = await testWorld("fixture/reference");
      const ports = createSimulatorPackPorts({ sha256: async (bytes) => sha256Hex(bytes) });
      const prior = published.artifact;
      const manifest = published.source.manifest as Record<string, unknown>;
      const path = "migrations/reviewed-rain.json";
      const migration = encodeResource({
        id: "fixture.reviewed-rain",
        version: 1,
        fromPackVersion: prior.version,
        toPackVersion: "2.0.0",
        steps: [
          {
            key: "fixture.rain",
            type: "world.environment.seed",
            version: 1,
            payload: { schemaVersion: 1, ...rainSeed(2500) },
          },
        ],
      });
      const source = {
        ...published.source,
        manifest: {
          ...manifest,
          version: "2.0.0",
          migrations: [
            { id: "fixture.reviewed-rain", version: 1, path, sha256: sha256Hex(migration) },
          ],
        },
        resources: { ...published.source.resources, [path]: migration },
      };
      const built = await buildWorldPack(source, ports);
      if (!built.ok) throw new Error(JSON.stringify(built.error));
      const declaration = {
        ...authoringIntent(common, "pinned-upgrade", [], []),
        source: { kind: "compiler" as const, authorRef: author.principalId },
      };
      const compiled = await compilePinnedWorldPackUpgrade(
        source,
        ports,
        built.value.artifact,
        prior,
        declaration,
        {
          ...catalog,
          world: await state(live),
          routedPartitionId: head.partitionId,
          heads: common.base.heads,
        },
      );
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
      expect(compiled.value.artifact).toEqual(built.value.artifact);
      expect(compiled.value.artifact.contentHash).not.toBe(prior.contentHash);
      expect(compiled.value.priorInstallation).toEqual(prior);
      expect(compiled.value.migrationSteps.map((step) => step.stepId)).toEqual([
        "fixture.reviewed-rain@1/fixture.rain",
      ]);
      expect(compiled.value.changeset.operations).toEqual([rainSeed(2500)]);
      const promotion = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(author),
        scope,
        compiled.value.changeset,
        catalog,
        "review-pinned-upgrade",
      );
      expectAppliedCommands(await promotion.apply(author), "world.environment.seed");
      expect((await state(scope.timelineId)).weather.rainIntensity).toBe(2500);
      expect((await promotion.review()).status).toBe("needs_confirmation");
      expect(
        (
          await owner.submit({
            ...advanceCommand(owner.world, "live-weather-after-upgrade-preview", 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 6100 },
          })
        ).status,
      ).toBe(200);
      const conflict = await promotion.review();
      expect(conflict).toMatchObject({
        status: "needs_answers",
        questions: [
          { kind: "modified_reference", opId: "rain", reference: "weather.rainIntensity" },
        ],
      });
      expect((await state(live)).weather.rainIntensity).toBe(6100);
      expect((await state(scope.timelineId)).weather.rainIntensity).toBe(2500);
      expect(manifest.version).toBe(prior.version);
      expect(published.source.resources[path]).toBeUndefined();
    },
  ),
);
