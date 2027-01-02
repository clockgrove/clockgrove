// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: Retained creator intent exposes catalog, schema, pack and current command-permission
//   incompatibilities as cancellation-only promotion questions.
import { storedPreviewChangeset } from "@clockgrove/domain";
import { worldRuleCommandEffects } from "@clockgrove/kernel";
import {
  PostgreSqlChangesetApplications,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { installedChangesetCatalog } from "../src/authoring-catalog.js";
import { authoringBranches, authoringIntent } from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it(
  "classifies current catalog and permission incompatibilities for retained ready intent without permitting overrides",
  promotionJourney(
    "fixture/reference+pond-stock",
    "promotion-conflicts",
    async ({ owner, db, initial, live, rows }) => {
      const { author, scope, common } = initial;
      const installed = await new PostgreSqlWorldOwnerReader(db).installedAuthoringResources(
        author,
        { ...scope, timelineId: live },
      );
      const catalog = installedChangesetCatalog(installed, {
        commands: [{ type: "world.weather.set", version: 2 }],
        commandEffects: worldRuleCommandEffects(),
      });
      const intent = authoringIntent(
        common,
        "conflict-intent",
        ["world.author.entities", "world.author.assets", "world.author.rules"],
        [
          {
            opId: "component",
            action: "create",
            target: "component",
            id: "conflict.voice",
            symbol: null,
            entityId: { symbol: "subject" },
            componentType: "clockgrove.conversation-mode",
            componentVersion: 1,
            value: { mode: "canonical" },
          },
          {
            opId: "asset",
            action: "create",
            target: "asset-binding",
            id: "conflict.binding",
            symbol: null,
            subjectId: { symbol: "subject" },
            assetId: "asset.pond-still",
          },
          {
            opId: "subject",
            action: "create",
            target: "entity",
            id: "conflict.subject",
            symbol: "subject",
            archetypeId: "fixture.water-source-kind@1",
            spaceId: { id: "snack-house" },
            locationId: null,
          },
          {
            opId: "rule",
            action: "create",
            target: "rule",
            id: "conflict.rule",
            symbol: null,
            rule: {
              schemaVersion: 1,
              id: "conflict.rule",
              version: 1,
              trigger: { kind: "event", eventType: "space.authored", eventVersion: 1 },
              condition: null,
              bindings: [],
              budget: { cooldownMs: 0n, maxDepth: 2, maxFanout: 1 },
              intents: [
                {
                  commandType: "world.weather.set",
                  commandVersion: 2,
                  payload: { rainIntensity: { op: "literal", type: "integer", value: 6700n } },
                },
              ],
            },
          },
        ],
      );
      const branches = authoringBranches(db);
      const promotion = promotionCase(
        db,
        branches,
        promotionCreator(author),
        scope,
        intent,
        catalog,
        "catalog-conflicts",
      );
      expectAppliedCommands(
        await promotion.apply(author),
        "world.entity.create",
        "world.component.create",
        "world.asset-binding.create",
        "world.rule.put",
      );
      const retained = await new PostgreSqlChangesetApplications(db).read(
        author,
        { ...scope, membershipId: author.worldMembershipId! },
        intent.changesetId,
      );
      if (!retained) throw new Error("missing admitted source");
      const source = storedPreviewChangeset(
        new TextEncoder().encode(retained.canonical),
        retained.changesetId,
        retained.changesetHash,
      )!;
      const before = await rows(
        "SELECT event_id FROM clockgrove.events WHERE timeline_id=$1 ORDER BY journal_position",
        [live],
      );
      for (const [kind, opId, changed] of [
        ["asset_version", "asset", { ...catalog, pack: { ...catalog.pack, assets: [] } }],
        [
          "schema_migration",
          "component",
          { ...catalog, pack: { ...catalog.pack, componentTypes: [] } },
        ],
        ["rule_policy_incompatibility", "rule", { ...catalog, commands: [] }],
        ["pack_change", "pack", { ...catalog, packContentHash: "changed-pack" }],
      ] as const) {
        const review = (
          answers = [] as { questionId: string; choice: "apply_proposed" | "cancel_promotion" }[],
        ) => branches.preparePromotion(author, scope, source, changed, kind, answers);
        const result = await review();
        if (kind !== "pack_change")
          expect(await branches.preparePromotion(author, scope, intent, changed, kind)).toEqual(
            result,
          );
        expect(result).toMatchObject({
          status: "needs_answers",
          questions: expect.arrayContaining([
            expect.objectContaining({ kind, opId, choices: ["cancel_promotion"] }),
          ]),
        });
        if (!("questions" in result)) throw new Error(result.status);
        const question = result.questions.find((q) => q.kind === kind)!;
        expect(
          await review([{ questionId: question.questionId, choice: "apply_proposed" }]),
        ).toMatchObject({ status: "answer_mismatch" });
        expect(
          await review([{ questionId: question.questionId, choice: "cancel_promotion" }]),
        ).toMatchObject({ status: "cancelled" });
        expect(
          await branches.preparePromotion(
            author,
            scope,
            { ...source, intentSummary: "changed source" },
            changed,
            kind,
          ),
        ).toMatchObject({
          status: kind === "pack_change" ? "needs_answers" : "original_intent_mismatch",
        });
      }
      const ready = await promotion.review();
      expect(ready).toMatchObject({
        status: "needs_confirmation",
        questions: [],
        resolved: expect.arrayContaining([
          { opId: "component", reference: "conflict.subject" },
          { opId: "asset", reference: "conflict.subject" },
        ]),
      });
      const emptyIntent = authoringIntent(common, "empty-intent", [], []);
      const empty = promotionCase(
        db,
        branches,
        promotionCreator(author),
        scope,
        emptyIntent,
        catalog,
        "empty-promotion",
      );
      expectAppliedCommands(await empty.apply(fixtureForkAuthor(owner, "empty-admission")));
      expect(
        await branches.preparePromotion(
          author,
          scope,
          emptyIntent,
          { ...catalog, packContentHash: "changed-pack" },
          "empty-pack",
        ),
      ).toMatchObject({
        status: "needs_answers",
        questions: [{ kind: "pack_change", opId: "pack", choices: ["cancel_promotion"] }],
      });
      await owner.withSqlClient((admin) =>
        admin.query(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-command'),roles=array_remove(roles,'owner') WHERE tenant_id=$1 AND timeline_id=$2 AND membership_id=$3",
          [scope.tenantId, live, author.worldMembershipId],
        ),
      );
      const denied = await promotion.review();
      expect(denied).toMatchObject({
        status: "needs_answers",
        questions: [
          { kind: "permission", reference: "runtime:world-command", choices: ["cancel_promotion"] },
        ],
      });
      expect(await empty.review()).toMatchObject({
        status: "needs_answers",
        questions: [{ kind: "permission", opId: "changeset", choices: ["cancel_promotion"] }],
      });
      expect(
        await rows(
          "SELECT event_id FROM clockgrove.events WHERE timeline_id=$1 ORDER BY journal_position",
          [live],
        ),
      ).toEqual(before);
    },
    { runtime: false },
  ),
);
