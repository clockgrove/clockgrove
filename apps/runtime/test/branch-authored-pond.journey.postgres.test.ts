import { decodeCanonicalNode } from "@clockgrove/application";
import type { PromotionAnswer, PromotionConfirmation } from "@clockgrove/contracts";
import { PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { commitPhysicalPromotion } from "../src/transfer-promotion.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import { authoringBranches, authoringIntent } from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import { fundedPondEdit, pondSeed, stock } from "./world-owner/funded-pond.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  confirmPromotion,
  expectAppliedCommands,
  expectPromotionQuestion,
  promotionJourney,
} from "./world-owner/physical-promotion.js";
import { promotionCreator } from "./world-owner/promotion-case.js";

it(
  "keeps the authored pond on its fork and commits one confirmed finite transfer on live",
  promotionJourney(
    "fixture/reference+pond-stock",
    "pond-author",
    async ({ owner, db: runtime, initial, state, live, rows }) => {
      const { cut, scope, author, common, catalog } = initial;
      const original = await state(live);
      const branches = authoringBranches(runtime);
      const donor = "fixture.household-water";
      const available = stock(original, donor);
      if (available === undefined || available < 500)
        throw new Error("reference pack must contain funded water stock");
      const changeset = { ...common, ...fundedPondEdit() };
      const apply = () =>
        applyBranchChangeset(runtime, branches, author, scope, changeset, catalog);
      const applied = await apply();
      expectAppliedCommands(
        applied,
        "world.space.create",
        "world.entity.create",
        "world.asset-binding.create",
        "world.resource.seed",
      );
      expect(await apply()).toEqual(applied);
      const preview = await state(scope.timelineId);
      expect(preview.entities.find((e) => e.objectId === "pond-1")).toMatchObject({
        spaceId: "pond-area",
        archetypeId: "fixture.water-source-kind@1",
        pose: { frameId: "frame-grove", coordinates: [50n, 50n] },
        resource: { kind: "water", quantity: 500 },
      });
      expect(preview.assetBindings).toEqual([
        { bindingId: "binding.pond", assetId: "asset.pond-still", subjectId: "pond-1" },
      ]);
      expect(stock(preview, donor)).toBe(available - 500);
      const tally = "fixture.rule-tally";
      const update = (id: string, archetypeId: string) => ({
        opId: id,
        action: "update",
        target: "entity",
        id: { id },
        archetypeId,
        spaceId: { id: "fixture.zz-household-store" },
        locationId: null,
      });
      const edit = (id: string, operations: unknown[]) =>
        applyBranchChangeset(
          runtime,
          branches,
          fixtureForkAuthor(owner, id),
          scope,
          authoringIntent(common, id, ["world.author.entities"], operations),
          catalog,
        );
      const priorTally = preview.entities.find((e) => e.objectId === tally)!;
      const retyped = await edit("change-holder-types", [
        update(donor, "fixture.water-source-kind@1"),
        update(tally, "fixture.household-water-kind@1"),
      ]);
      expectAppliedCommands(retyped, "world.entity.update", "world.entity.update");
      const changed = await state(scope.timelineId);
      expect(stock(changed, donor)).toBe(available - 500);
      expect(changed.entities.find((e) => e.objectId === tally)).toMatchObject({
        archetypeId: "fixture.household-water-kind@1",
        resource: priorTally.resource,
        pose: priorTally.pose,
      });
      const retire = { opId: "retire", action: "remove", target: "entity", id: { id: tally } };
      const retired = await edit("retire-holder", [retire]);
      expectAppliedCommands(retired, "world.entity.remove");
      expect(await edit("retire-holder", [retire])).toEqual(retired);
      expect(
        (await state(scope.timelineId)).entities.find((e) => e.objectId === tally),
      ).toMatchObject({
        lifecycle: { status: "retired" },
        resource: { kind: "water", quantity: 0 },
      });
      expect(await state(live)).toEqual(original);
      // A seed for an existing target gives a separately ready application on the same preview.
      const recipient = "fixture.water-bowl";
      const fill = authoringIntent(
        common,
        "refill-bowl",
        ["world.author.resources"],
        [{ ...pondSeed, quantity: 2n, entityId: { id: recipient } }],
        "Add 2 units of water",
      );
      const creator = { ...author, requestId: author.requestId + "-refill" };
      const refill = await applyBranchChangeset(runtime, branches, creator, scope, fill, catalog);
      expect(refill, JSON.stringify(refill)).toMatchObject({ status: "ready" });
      const useWater = async (id: string, type: string, payload: Record<string, unknown>) => {
        const request = await owner.submit({
          ...advanceCommand(owner.world, id, 0n, (await state(live)).revision),
          type,
          payload: { schemaVersion: 1, kind: "water", ...payload },
        });
        expect(request.status, JSON.stringify(request.body)).toBe(200);
      };
      const spend = (id: string, quantity: number) =>
        useWater(id, "resource.transfer", {
          fromObjectId: donor,
          toObjectId: recipient,
          quantity,
        });
      await spend("live-watering", 1);
      const assess = (answers: PromotionAnswer[] = [], confirmation?: PromotionConfirmation) =>
        branches.preparePromotion(
          creator,
          scope,
          fill,
          catalog,
          "bowl-promotion",
          answers,
          confirmation,
        );
      const budget = expectPromotionQuestion(await assess(), {
        kind: "budget",
        opId: "water",
        before: { requested: 2n, donor: { id: donor, quantity: available } },
        current: {
          requested: 2n,
          affordable: true,
          donor: { id: donor, quantity: available - 1 },
          target: {
            id: recipient,
            kind: "water",
            quantity: stock(original, recipient)! + 1,
          },
        },
      });
      const answers: PromotionAnswer[] = [
        { questionId: budget.questionId, choice: "apply_proposed" },
      ];
      const show = await assess(answers);
      if (!("operationsHash" in show)) throw new Error("expected exact transfer confirmation");
      expect(show).toMatchObject({
        status: "needs_confirmation",
        commands: [
          {
            opId: "water",
            type: "resource.transfer",
            grant: "world.author.resources",
            liveGrant: "runtime:world-command",
            payload: {
              schemaVersion: 1,
              fromObjectId: donor,
              toObjectId: recipient,
              kind: "water",
              quantity: 2,
            },
          },
        ],
      });
      const confirmation = confirmPromotion(show.operationsHash);
      expect((await assess(answers, confirmation)).status).toBe("confirmed");
      expect(stock(await state(live), donor)).toBe(available - 1);
      // Advancing live between display and confirmation cannot write the old operations.
      const liveAuthor = promotionCreator(creator);
      const promotion = [liveAuthor, scope, fill, catalog, "bowl-promotion"] as const;
      const write = (
        answers: PromotionAnswer[],
        confirmation: PromotionConfirmation,
        journal?: PostgreSqlWorldCommandJournal,
      ) =>
        commitPhysicalPromotion(
          runtime,
          branches,
          ...promotion,
          answers,
          confirmation,
          journal && (() => journal),
        );
      class ConcurrentLiveSpend extends PostgreSqlWorldCommandJournal {
        override async executeWorldCommand(
          ...args: Parameters<PostgreSqlWorldCommandJournal["executeWorldCommand"]>
        ) {
          await spend("presentation-race", 1);
          return super.executeWorldCommand(...args);
        }
      }
      expect((await write(answers, confirmation, new ConcurrentLiveSpend(runtime))).status).toBe(
        "live_head_moved",
      );
      expect((await write(answers, confirmation)).status).toBe("answer_mismatch");
      const revised = await assess();
      if (!("questions" in revised) || !("questionId" in revised.questions[0]!))
        throw new Error("expected fresh stock question");
      const accepted: PromotionAnswer[] = [
        { questionId: revised.questions[0]!.questionId, choice: "apply_proposed" },
      ];
      const offered = await assess(accepted);
      if (!("operationsHash" in offered)) throw new Error("expected fresh operations");
      const approved = confirmPromotion(offered.operationsHash);
      const transferId = offered.commands[0]!.commandId;
      const previewBeforeCommit = await state(scope.timelineId);
      expect(approved.operationsHash).not.toBe(confirmation.operationsHash);
      await expect(
        write(
          accepted,
          approved,
          new PostgreSqlWorldCommandJournal(runtime, undefined, { failureStage: "after-kernel" }),
        ),
      ).rejects.toThrow(/after-kernel/);
      expect(stock(await state(live), donor)).toBe(available - 2);
      const evidence = () =>
        rows(
          `SELECT e.event_type,e.event_id,e.payload->'kernelEvent' AS kernel,e.attribution->>'authorityDecisionId' AS origin,
          d.inputs->'promotion' AS promotion,(pr.xmin=d.xmin AND pr.xmin=e.xmin) AS same_commit FROM clockgrove.promotions pr
          JOIN clockgrove.authority_decisions d USING(tenant_id,command_id,authority_decision_id)
          JOIN clockgrove.events e USING(tenant_id,world_id,timeline_id,command_id)
          WHERE d.tenant_id=$1 AND d.timeline_id=$2 AND d.command_id=$3 ORDER BY e.journal_position`,
          [scope.tenantId, live, transferId],
        );
      expect(await evidence()).toEqual([]);
      expect(
        await rows(
          "SELECT command_id FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2",
          [scope.tenantId, transferId],
        ),
      ).toEqual([]);
      const changeLiveGrant = (grant: boolean) =>
        owner.withSqlClient((db) =>
          db.query(
            grant
              ? "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-command') WHERE tenant_id=$1 AND membership_id=$2 AND timeline_id=$3"
              : "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-command') WHERE tenant_id=$1 AND membership_id=$2 AND timeline_id=$3",
            [scope.tenantId, liveAuthor.worldMembershipId, live],
          ),
        );
      await changeLiveGrant(false);
      await expect(write(accepted, approved)).rejects.toThrow(/permission required/);
      expect(await evidence()).toEqual([]);
      await changeLiveGrant(true);
      expect((await write(accepted, confirmation)).status).toBe("needs_confirmation");
      const [liveHead] = await rows(
        "SELECT max(journal_position)::text AS head FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2",
        [scope.tenantId, live],
      );
      const livePosition = (liveHead as { head: string }).head;
      let lostReply = false;
      const receipt = await write(
        accepted,
        approved,
        new PostgreSqlWorldCommandJournal(runtime, undefined, {
          afterCommit: async () => {
            lostReply = true;
            throw new Error("lost committed reply");
          },
        }),
      );
      expect(lostReply).toBe(true);
      expect(receipt).toMatchObject({
        status: "committed",
        commandId: transferId,
        operationsHash: approved.operationsHash,
      });
      if (!("canonicalEventIds" in receipt)) throw new Error("expected ordinary live receipt");
      const suffix = await rows(
        `SELECT e.event_id,e.command_id,
          EXISTS (SELECT FROM clockgrove.events b WHERE b.tenant_id=e.tenant_id AND b.timeline_id=$4 AND b.event_id=e.event_id) AS preview_copy
          FROM clockgrove.events e WHERE e.tenant_id=$1 AND e.timeline_id=$2 AND e.journal_position>$3::bigint ORDER BY e.journal_position`,
        [scope.tenantId, live, livePosition, scope.timelineId],
      );
      expect(suffix).toEqual(
        receipt.canonicalEventIds.map((event_id) => ({
          event_id,
          command_id: transferId,
          preview_copy: false,
        })),
      );
      const records = await evidence();
      expect(records).toMatchObject([
        {
          event_type: "resource.transferred",
          event_id: receipt.canonicalEventIds[0],
          origin: receipt.authorityDecisionId,
          same_commit: true,
          promotion: {
            originalHash: offered.originalHash,
            manifestHash: cut.manifestHash,
            rebasedHash: offered.changesetHash,
            operationsHash: approved.operationsHash,
            branchTimelineId: scope.timelineId,
          },
        },
      ]);
      expect(decodeCanonicalNode((records[0] as { kernel: unknown }).kernel)).toMatchObject({
        type: "resource.transferred",
        payload: { fromObjectId: donor, toObjectId: recipient, kind: "water", quantity: 2 },
        attribution: {
          authorityDecisionId: receipt.authorityDecisionId,
          causalRootActionId: "action:" + transferId,
        },
      });
      expect(stock(await state(live), donor)).toBe(available - 4);
      expect(stock(await state(live), recipient)).toBe(stock(original, recipient)! + 4);
      expect(await state(scope.timelineId)).toEqual(previewBeforeCommit);
      const replayed = await expectHistoryReplayInert(owner);
      expect(replayed.eventsApplied).toBeGreaterThan(0);
      await spend("receiver-limit", 1);
      expect(
        await withClient(owner.fixture.environment, (fresh) =>
          commitPhysicalPromotion(
            fresh,
            authoringBranches(fresh),
            ...promotion,
            accepted,
            approved,
          ),
        ),
      ).toEqual(receipt);
      expect(await write(answers, confirmation)).toEqual({ status: "idempotency_conflict" });
      expect(await evidence()).toEqual(records);
      expect(await assess()).toMatchObject({
        status: "needs_answers",
        questions: [
          { choices: ["cancel_promotion"], current: { targetCapacity: 6, affordable: false } },
        ],
      });
      const drink = (objectId: string, quantity: number) =>
        useWater("drink-" + objectId, "resource.consume", { objectId, quantity });
      await drink(recipient, 4);
      await drink(donor, available - 5 - 1);
      expect(await assess(answers, confirmation)).toMatchObject({
        status: "answer_mismatch",
        questions: [
          {
            kind: "budget",
            choices: ["cancel_promotion"],
            current: { requested: 2n, donor: { quantity: 1 }, affordable: false },
          },
        ],
      });
      const short = await assess();
      if (!("questions" in short) || !("questionId" in short.questions[0]!))
        throw new Error("expected insufficient funds");
      expect(
        (await assess([{ questionId: short.questions[0]!.questionId, choice: "apply_proposed" }]))
          .status,
      ).toBe("answer_mismatch");
      expect(stock(await state(live), donor)).toBe(1);
    },
  ),
  180_000,
);
