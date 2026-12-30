// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: A reviewed finite donor transfer commits fresh live stock once, preserves preview
//   state, and replays without effects.
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringIntent,
  settleAuthoringRules,
} from "./world-owner/authoring.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it(
  "promotes a funded transfer with a complete live journal delta isolated from private branch history",
  promotionJourney(
    "fixture/reference+pond-stock",
    "resource-promotion",
    async ({ owner, db, initial, live, state, rows }) => {
      const { author, scope, common, catalog } = initial;
      const intent = authoringIntent(
        common,
        "water-preview",
        ["world.author.resources"],
        [
          {
            opId: "water",
            action: "seed",
            kind: "resource",
            entityId: { id: "fixture.water-bowl" },
            quantity: 4n,
          },
        ],
      );
      const promotion = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(author),
        scope,
        intent,
        catalog,
        "promote-water",
      );
      const balances = async (timeline: string) =>
        (await state(timeline)).entities
          .filter((e) => ["fixture.household-water", "fixture.water-bowl"].includes(e.objectId))
          .map((e) => [e.objectId, e.resource!.quantity]);
      expectAppliedCommands(await promotion.apply(author), "world.resource.seed");
      const unresolvedPolicy = await authoringBranches(db).preparePromotion(
        author,
        scope,
        intent,
        catalog,
        "missing-seed-policy",
      );
      expect(unresolvedPolicy).toMatchObject({
        status: "needs_answers",
        questions: [
          {
            kind: "rule_policy_incompatibility",
            opId: "water",
            reference: "policy.previewSeedStock",
            choices: ["cancel_promotion"],
          },
        ],
      });
      if (!("questions" in unresolvedPolicy)) throw new Error(unresolvedPolicy.status);
      expect(
        await authoringBranches(db).preparePromotion(
          author,
          scope,
          intent,
          catalog,
          "missing-seed-policy",
          [{ questionId: unresolvedPolicy.questions[0]!.questionId, choice: "apply_proposed" }],
        ),
      ).toMatchObject({ status: "answer_mismatch" });
      expect(await promotion.review()).toMatchObject({
        status: "needs_confirmation",
        questions: [],
        resolved: [
          { opId: "water", reference: "fixture.water-bowl" },
          { opId: "water", reference: "fixture.household-water" },
        ],
      });
      const preview = await state(scope.timelineId);
      const before = await state(live);
      const transfer = async (id: string, quantity = 1, toObjectId = "fixture.water-bowl") => {
        const current = await state(live);
        const result = await owner.submit({
          ...advanceCommand(owner.world, id, 0n, current.revision),
          type: "resource.transfer",
          payload: {
            schemaVersion: 1,
            fromObjectId: "fixture.household-water",
            toObjectId,
            kind: "water",
            quantity,
          },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      };
      await transfer("live-stock-before-review");
      const review = await promotion.review();
      if (!("questions" in review) || review.status !== "needs_answers")
        throw new Error(review.status);
      expect(review.questions).toMatchObject([
        {
          opId: "water",
          kind: "modified_reference",
          reference: "fixture.water-bowl",
          before: { resource: { quantity: 0 } },
          current: { resource: { quantity: 1 } },
        },
        {
          opId: "water",
          kind: "modified_reference",
          reference: "fixture.household-water",
          before: { resource: { quantity: 4096 } },
          current: { resource: { quantity: 4095 } },
        },
      ]);
      const answers = review.questions.map((q) => ({
        questionId: q.questionId,
        choice: "apply_proposed" as const,
      }));
      const displayed = await promotion.review(answers);
      if (!("operationsHash" in displayed)) throw new Error(displayed.status);
      await transfer("live-stock-after-review");
      expect(await promotion.confirm(displayed.operationsHash, answers)).toMatchObject({
        status: "answer_mismatch",
      });
      const refreshed = await promotion.review();
      if (!("questions" in refreshed)) throw new Error(refreshed.status);
      const currentAnswers = refreshed.questions.map((q) => ({
        questionId: q.questionId,
        choice: "apply_proposed" as const,
      }));
      const plan = await promotion.review(currentAnswers);
      if (!("operationsHash" in plan)) throw new Error(plan.status);
      expect(plan.commands).toMatchObject([
        { type: "world.resource.seed", payload: { quantity: 4n } },
      ]);
      // Seed distinct private preview history; none is an authoring operation.
      await owner.withSqlClient((client) =>
        client.query(
          `INSERT INTO clockgrove.events OVERRIDING USER VALUE
        SELECT (jsonb_populate_record(NULL::clockgrove.events, to_jsonb(e) ||
          jsonb_build_object('event_id','private-'||kind,'event_type',kind,
            'stream_sequence',e.stream_sequence+n,
            'partition_sequence',e.partition_sequence+n,
            'payload',jsonb_build_object('privatePreviewHistory',kind),
            'payload_hash','private-'||kind,
            'event_bytes',convert_to('private-'||kind,'UTF8')))).*
        FROM (SELECT * FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
          AND timeline_id=$3 ORDER BY partition_sequence DESC LIMIT 1) e
        CROSS JOIN (VALUES ('memory.recorded',1),('conversation.message',2),
          ('tool.result',3),('delivery.approved',4)) private(kind,n)`,
          [scope.tenantId, scope.worldId, scope.timelineId],
        ),
      );
      const history = (timeline: string) =>
        rows(
          `SELECT event_id,command_id,event_type,payload_hash,event_bytes,payload
        FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
        ORDER BY journal_position`,
          [scope.tenantId, scope.worldId, timeline],
        );
      const branchHistory = await history(scope.timelineId);
      expect(branchHistory.filter((e) => String(e.event_id).startsWith("private-"))).toHaveLength(
        4,
      );
      const liveHistory = await history(live);
      const receipt = await promotion.confirm(plan.operationsHash, currentAnswers);
      if (!("receipts" in receipt)) throw new Error(receipt.status);
      expect(receipt.canonicalEventIds).toHaveLength(1);
      const afterHistory = await history(live);
      expect(afterHistory.slice(0, liveHistory.length)).toEqual(liveHistory);
      const delta = afterHistory.slice(liveHistory.length);
      expect(delta.map((e) => e.event_id)).toEqual(receipt.canonicalEventIds);
      expect(delta.map((e) => e.command_id)).toEqual([receipt.commandId]);
      for (const event of delta)
        for (const privateEvent of branchHistory) {
          expect(event.event_id).not.toEqual(privateEvent.event_id);
          expect(event.event_bytes).not.toEqual(privateEvent.event_bytes);
          expect(event.payload_hash).not.toEqual(privateEvent.payload_hash);
        }
      expect(await history(scope.timelineId)).toEqual(branchHistory);
      expect(await balances(live)).toEqual([
        ["fixture.household-water", 4090],
        ["fixture.water-bowl", 6],
      ]);
      expect(await promotion.confirm(plan.operationsHash, currentAnswers)).toEqual(receipt);
      expect(await promotion.confirm(displayed.operationsHash, answers)).toEqual({
        status: "idempotency_conflict",
      });
      const events = await rows(
        "SELECT timeline_id,command_id,event_id,payload->'kernelEvent' AS event FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND event_type='resource.transferred' AND command_id=$3",
        [scope.tenantId, scope.worldId, receipt.commandId],
      );
      expect(
        events.map(({ event, ...row }) => ({
          ...row,
          transfer: (decodeCanonicalNode(event) as { payload: unknown }).payload,
        })),
      ).toEqual([
        {
          timeline_id: live,
          command_id: receipt.commandId,
          event_id: receipt.canonicalEventIds[0],
          transfer: {
            fromObjectId: "fixture.household-water",
            toObjectId: "fixture.water-bowl",
            kind: "water",
            quantity: 4,
          },
        },
      ]);
      expect(await state(scope.timelineId)).toEqual(preview);
      expect(
        before.entities.find((e) => e.objectId === "fixture.water-bowl")?.resource?.quantity,
      ).toBe(0);
      await expectHistoryReplayInert(owner);
      await transfer("exhaust-live-stock", 4090, "fixture.rule-tally");
      const exhausted = await promotion.review([], "promote-exhausted-water");
      expect(exhausted).toMatchObject({
        status: "needs_answers",
        questions: expect.arrayContaining([
          {
            questionId: expect.any(String),
            opId: "water",
            kind: "budget",
            reference: "fixture.household-water",
            before: expect.any(Object),
            current: expect.objectContaining({
              resource: expect.objectContaining({ quantity: 0 }),
            }),
            choices: ["cancel_promotion"],
          },
        ]),
      });
      await settleAuthoringRules(owner, db, { ...initial, scope: { ...scope, timelineId: live } });
      const retirement = await authoringFixture(owner, "retire-empty-donor");
      const componentId = "fixture.household-water/clockgrove.resource@1";
      const currentResource = (await state(live)).entities.find(
        (entity) => entity.objectId === "fixture.household-water",
      )!.resource!;
      const updateComponent = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(retirement.author),
        retirement.scope,
        authoringIntent(
          retirement.common,
          "review-empty-resource-component",
          ["world.author.entities"],
          [
            {
              opId: "component",
              action: "update",
              target: "component",
              id: { id: componentId },
              entityId: { id: "fixture.household-water" },
              componentType: "clockgrove.resource",
              componentVersion: 1,
              value: currentResource,
            },
          ],
        ),
        retirement.catalog,
        "review-empty-resource-component",
      );
      expectAppliedCommands(
        await updateComponent.apply(retirement.author),
        "world.component.update",
      );
      const retirementAuthor = await authoringFixture(
        owner,
        "retire-donor-command",
        retirement.cut,
      );
      const retire = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(retirementAuthor.author),
        retirement.scope,
        authoringIntent(
          retirementAuthor.common,
          "retire-empty-donor",
          ["world.author.entities"],
          [
            {
              opId: "retire",
              action: "remove",
              target: "entity",
              id: { id: "fixture.household-water" },
            },
          ],
        ),
        retirement.catalog,
        "retire-empty-donor",
      );
      expectAppliedCommands(await retire.apply(retirementAuthor.author), "world.entity.remove");
      const removal = await retire.review();
      if (!("operationsHash" in removal)) throw new Error(removal.status);
      expect(await retire.confirm(removal.operationsHash)).toMatchObject({ status: "committed" });
      expect(await promotion.review([], "retired-seed-donor")).toMatchObject({
        status: "needs_answers",
        questions: expect.arrayContaining([
          expect.objectContaining({
            kind: "deleted_reference",
            opId: "water",
            reference: "fixture.household-water",
            current: null,
            choices: ["cancel_promotion"],
          }),
        ]),
      });
      expect(await updateComponent.review()).toMatchObject({
        status: "needs_answers",
        questions: expect.arrayContaining([
          expect.objectContaining({
            kind: "deleted_reference",
            opId: "component",
            reference: componentId,
            current: null,
            choices: ["cancel_promotion"],
          }),
        ]),
      });
    },
  ),
  120_000,
);

it(
  "blocks the seed that cumulatively exhausts live donor stock",
  promotionJourney(
    "fixture/reference+pond-stock",
    "cumulative-seeds",
    async ({ owner, db, initial, live, state }) => {
      const { author, scope, common, catalog } = initial;
      const intent = authoringIntent(
        common,
        "two-seeds",
        ["world.author.resources"],
        [
          {
            opId: "first",
            action: "seed",
            kind: "resource",
            entityId: { id: "fixture.rule-tally" },
            quantity: 2000n,
          },
          {
            opId: "second",
            action: "seed",
            kind: "resource",
            entityId: { id: "fixture.rule-tally" },
            quantity: 2000n,
          },
        ],
      );
      const promotion = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(author),
        scope,
        intent,
        catalog,
        "two-seeds",
      );
      expectAppliedCommands(
        await promotion.apply(author),
        "world.resource.seed",
        "world.resource.seed",
      );
      const current = await state(live);
      expect(
        (
          await owner.submit({
            ...advanceCommand(owner.world, "spend-live-stock", 0n, current.revision),
            type: "resource.transfer",
            payload: {
              schemaVersion: 1,
              fromObjectId: "fixture.household-water",
              toObjectId: "fixture.rule-tally",
              kind: "water",
              quantity: 100,
            },
          })
        ).status,
      ).toBe(200);
      const before = await state(live);
      const review = await promotion.review();
      if (!("questions" in review)) throw new Error(review.status);
      expect(review.status).toBe("needs_answers");
      expect(review.questions.filter((q) => q.kind === "budget")).toMatchObject([
        {
          opId: "second",
          reference: "fixture.household-water",
          before: { resource: { quantity: 4096 } },
          current: { resource: { quantity: 3996 }, availableQuantity: 1996 },
          choices: ["cancel_promotion"],
        },
      ]);
      const acceptedDifferences = review.questions
        .filter((q) => q.kind !== "budget")
        .map((q) => ({ questionId: q.questionId, choice: "apply_proposed" as const }));
      expect(await promotion.review(acceptedDifferences)).toMatchObject({
        status: "needs_answers",
      });
      const answers = review.questions.map((q) => ({
        questionId: q.questionId,
        choice: "apply_proposed" as const,
      }));
      expect(await promotion.review(answers)).toMatchObject({ status: "answer_mismatch" });
      const budget = review.questions.find((q) => q.kind === "budget")!;
      expect(
        await promotion.review([{ questionId: budget.questionId, choice: "cancel_promotion" }]),
      ).toMatchObject({ status: "cancelled" });
      expect(await state(live)).toEqual(before);
    },
  ),
);
