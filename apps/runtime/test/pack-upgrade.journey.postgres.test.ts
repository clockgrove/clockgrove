// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Pinned pack migrations compile to typed preview intent and show a semantic conflict
//   against the current live head without modifying the published source.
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
    async ({ owner, db, initial, live, state, rows }) => {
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
        {
          artifact: compiled.value.artifact,
          priorInstallation: compiled.value.priorInstallation,
          migrationIds: compiled.value.migrationSteps.map((step) => step.stepId),
        },
      );
      const applied = await promotion.apply(author);
      expectAppliedCommands(applied, "world.environment.seed");
      if (!("commands" in applied)) throw new Error("expected preview commands");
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
      if (!("questions" in conflict) || !conflict.questions?.[0])
        throw new Error("expected a current-head conflict question");
      const answers = [
        { questionId: conflict.questions[0].questionId, choice: "apply_proposed" as const },
      ];
      const plan = await promotion.review(answers);
      if (!("operationsHash" in plan)) throw new Error("expected confirmed migration plan");
      expect(plan.status).toBe("needs_confirmation");
      expect(plan.commands).toMatchObject([
        { type: "world.environment.seed", payload: { opId: "rain", value: 2500 } },
      ]);
      expect(plan.commands[0]!.commandId).not.toBe(applied.commands[0]!.commandId);
      const saved = await promotion.confirm(plan.operationsHash, answers);
      if (!("receipts" in saved)) throw new Error("expected committed migration receipt");
      expect(saved.packUpgrade).toEqual({
        artifact: built.value.artifact,
        priorInstallation: prior,
        migrationIds: ["fixture.reviewed-rain@1/fixture.rain"],
      });
      expect(
        await rows(
          "SELECT inputs#>'{promotion,packUpgrade}' AS upgrade FROM clockgrove.authority_decisions WHERE tenant_id=$1 AND authority_decision_id=$2",
          [scope.tenantId, saved.authorityDecisionId],
        ),
      ).toEqual([
        {
          upgrade: {
            artifact: built.value.artifact,
            priorInstallation: prior,
            migrationIds: ["fixture.reviewed-rain@1/fixture.rain"],
          },
        },
      ]);
      expect(
        await rows(
          "SELECT pack_id,pack_version,content_hash FROM clockgrove_birth.pack_installations WHERE tenant_id=$1 AND world_id=$2",
          [scope.tenantId, scope.worldId],
        ),
      ).toEqual([
        { pack_id: prior.packId, pack_version: prior.version, content_hash: prior.contentHash },
      ]);
      expect(saved.receipts).toEqual([
        {
          commandId: plan.commands[0]!.commandId,
          authorityDecisionId: saved.authorityDecisionId,
          status: "committed",
          canonicalEventIds: saved.canonicalEventIds,
        },
      ]);
      expect(saved.canonicalEventIds).toHaveLength(1);
      expect(
        await rows(
          "SELECT command_id,event_type,attribution->>'authorityDecisionId' AS decision FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 AND event_id=$3",
          [scope.tenantId, live, saved.canonicalEventIds[0]],
        ),
      ).toEqual([
        {
          command_id: plan.commands[0]!.commandId,
          event_type: "weather.changed",
          decision: saved.authorityDecisionId,
        },
      ]);
      expect((await state(live)).weather.rainIntensity).toBe(2500);
      expect(await promotion.confirm(plan.operationsHash, answers)).toEqual(saved);
      await owner.withSqlClient((admin) =>
        admin.query(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author') WHERE tenant_id=$1 AND membership_id=$2",
          [scope.tenantId, author.worldMembershipId],
        ),
      );
      await expect(promotion.confirm(plan.operationsHash, answers)).rejects.toThrow(
        "current author authority",
      );
      expect(manifest.version).toBe(prior.version);
      expect(published.source.resources[path]).toBeUndefined();
    },
  ),
);
