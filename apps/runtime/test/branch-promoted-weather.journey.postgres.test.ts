// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5.3
// test-claim: An answered weather conflict commits one confirmed fresh live command while
//   preserving its preview.
import { canonicalBytes } from "@clockgrove/application";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, connect, withClient } from "./world-fixture.js";
import { authoringBranches, authoringIntent, rainSeed } from "./world-owner/authoring.js";
import { expectPromotionQuestion, promotionJourney } from "./world-owner/physical-promotion.js";
import { confirmPromotion, promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it(
  "promotes fresh confirmed weather and recovers interruption before, during and after commit",
  promotionJourney(
    "fixture/reference",
    "weather-promotion",
    async ({ owner, db, initial, live, state, rows }) => {
      const { author, scope, common, catalog } = initial;
      const original = await state(live);
      const intent = authoringIntent(
        common,
        "rain-preview",
        ["world.author.resources"],
        [rainSeed(2500)],
        "Set rain intensity to 2500",
      );
      const attempt = (client: PostgreSqlClient = db) =>
        promotionCase(
          client,
          authoringBranches(client),
          promotionCreator(author),
          scope,
          intent,
          catalog,
          "promote-weather",
        );
      const promotion = attempt();
      const applied = await promotion.apply(author);
      if (!("commands" in applied) || applied.status !== "ready")
        throw new Error("expected a ready weather preview");
      const preview = await state(scope.timelineId);
      expect(preview.weather.rainIntensity).toBe(2500);
      const forkCommand = applied.commands[0]!.commandId;
      const previewEvents = () =>
        rows(
          "SELECT event_id FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 AND command_id=$3 AND event_type='weather.changed'",
          [scope.tenantId, scope.timelineId, forkCommand],
        ) as Promise<{ event_id: string }[]>;
      const recordedPreview = await previewEvents();
      expect(recordedPreview).toHaveLength(1);
      const liveChange = await owner.submit({
        ...advanceCommand(owner.world, "rain-moved-on-live", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 7000 },
      });
      expect(liveChange.status, JSON.stringify(liveChange.body)).toBe(200);
      const review = await promotion.review();
      const changedWeather = expectPromotionQuestion(review, {
        kind: "modified_reference",
        reference: "weather.rainIntensity",
        before: original.weather.rainIntensity,
        current: 7000,
      });
      const firstAnswers = [
        { questionId: changedWeather.questionId, choice: "apply_proposed" as const },
      ];
      const display = await promotion.review(firstAnswers);
      if (!("operationsHash" in display)) throw new Error("expected the first weather display");
      const changedAfterReview = await owner.submit({
        ...advanceCommand(owner.world, "rain-after-display", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 6200 },
      });
      expect(changedAfterReview.status).toBe(200);
      expect(await promotion.confirm(display.operationsHash, firstAnswers)).toMatchObject({
        status: "answer_mismatch",
      });
      expect((await state(live)).weather.rainIntensity).toBe(6200);
      const refreshed = expectPromotionQuestion(await promotion.review(), {
        kind: "modified_reference",
        reference: "weather.rainIntensity",
        current: 6200,
      });
      expect(refreshed.questionId).not.toBe(changedWeather.questionId);
      const answers = [{ questionId: refreshed.questionId, choice: "apply_proposed" as const }];
      const plan = await promotion.review(answers);
      if (!("operationsHash" in plan))
        throw new Error("expected weather operations for confirmation");
      expect(plan.status).toBe("needs_confirmation");
      expect(plan.changesetHash).not.toBe(plan.originalHash);
      expect(plan.commands).toMatchObject([
        { type: "world.environment.seed", payload: { opId: "rain", value: 2500 } },
      ]);
      const commandId = plan.commands[0]!.commandId;
      expect(commandId).not.toBe(forkCommand);
      const liveHead = await owner.sql(
        `SELECT max(journal_position) FROM clockgrove.events WHERE timeline_id='${live}'`,
      );
      const liveSuffix = () =>
        rows(
          "SELECT command_id,event_id,event_type,attribution->>'authorityDecisionId' AS decision FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 AND journal_position>$3::bigint ORDER BY journal_position",
          [scope.tenantId, live, liveHead],
        );
      expect(await promotion.confirm(plan.originalHash, answers)).toMatchObject({
        status: "needs_confirmation",
      });
      expect(await liveSuffix()).toEqual([]);
      for (const phase of ["before", "during", "after"] as const) {
        const connection = connect(owner.fixture.environment);
        try {
          const backend = await connection.query("SELECT pg_backend_pid() AS pid");
          const { pid } = backend.rows[0] as { pid: number };
          let started = false;
          let interrupted = false;
          const client: PostgreSqlClient = {
            query: async (sql, values) => {
              const begin = sql.includes("clockgrove.begin_command(");
              const boundary =
                phase === "before"
                  ? begin
                  : phase === "during"
                    ? sql.includes("clockgrove.append_command(")
                    : started && sql === "COMMIT";
              if (begin) started = true;
              const result =
                boundary && phase === "before" ? { rows: [] } : await connection.query(sql, values);
              if (boundary && !interrupted) {
                interrupted = true;
                await owner.withSqlClient((admin) =>
                  admin.query("SELECT pg_terminate_backend($1)", [pid]),
                );
                throw new Error(`interrupted ${phase} promotion commit`);
              }
              return result;
            },
          };
          await expect(attempt(client).confirm(plan.operationsHash, answers)).rejects.toThrow();
          expect(interrupted).toBe(true);
        } finally {
          await connection.close().catch(() => undefined);
        }
        expect(await liveSuffix()).toHaveLength(phase === "after" ? 1 : 0);
        expect((await state(live)).weather.rainIntensity).toBe(phase === "after" ? 2500 : 6200);
      }
      const saved = await withClient(owner.fixture.environment, (client) =>
        attempt(client).confirm(plan.operationsHash, answers),
      );
      if (!("receipts" in saved))
        throw new Error(`expected committed weather receipt: ${saved.status}`);
      expect(saved.receipts).toEqual([
        {
          commandId,
          authorityDecisionId: saved.authorityDecisionId,
          status: "committed",
          canonicalEventIds: saved.canonicalEventIds,
        },
      ]);
      expect(saved.canonicalEventIds).toHaveLength(1);
      expect(
        await rows(
          `SELECT p.branch_timeline_id,p.command_ids,r.canonical_event_ids,
        d.inputs#>>'{promotion,originalHash}' AS original,d.inputs#>>'{promotion,rebasedHash}' AS rebased,
        d.inputs#>>'{promotion,confirmationDocument}' AS conflicts,d.inputs#>>'{promotion,answersDocument}' AS answers
        FROM clockgrove.promotions p JOIN clockgrove.authority_decisions d USING (tenant_id,authority_decision_id,command_id)
        JOIN clockgrove.command_receipts r USING (tenant_id,command_id,authority_decision_id)
        WHERE p.tenant_id=$1 AND p.promotion_id=$2`,
          [scope.tenantId, "promote-weather"],
        ),
      ).toEqual([
        {
          branch_timeline_id: scope.timelineId,
          command_ids: [saved.commandId],
          canonical_event_ids: saved.canonicalEventIds,
          original: plan.originalHash,
          rebased: plan.changesetHash,
          conflicts: plan.confirmationDocument,
          answers: new TextDecoder().decode(
            canonicalBytes({ answers, confirmation: confirmPromotion(plan.operationsHash) }),
          ),
        },
      ]);
      expect(saved.canonicalEventIds).not.toContain(recordedPreview[0]!.event_id);
      const expected = [
        {
          command_id: commandId,
          event_id: saved.canonicalEventIds[0],
          event_type: "weather.changed",
          decision: saved.authorityDecisionId,
        },
      ];
      expect(await liveSuffix()).toEqual(expected);
      expect((await state(live)).weather.rainIntensity).toBe(2500);
      expect(await promotion.confirm(plan.operationsHash, answers)).toEqual(saved);
      expect(await promotion.confirm(display.operationsHash, firstAnswers)).toEqual({
        status: "idempotency_conflict",
      });
      expect(await liveSuffix()).toEqual(expected);
      expect(await previewEvents()).toEqual(recordedPreview);
      expect(await state(scope.timelineId)).toEqual(preview);
      await owner.withSqlClient((admin) =>
        admin.query(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author') WHERE tenant_id=$1 AND membership_id=$2",
          [scope.tenantId, author.worldMembershipId],
        ),
      );
      await expect(promotion.confirm(plan.operationsHash, answers)).rejects.toThrow(
        "current author authority",
      );
      expect(await liveSuffix()).toEqual(expected);
    },
  ),
  120_000,
);
