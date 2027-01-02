// test-tier: 2
// test-seconds: 18
// test-claim: An original rule and its signed newer version produce separate recorded runs and
//   effects from the same verified base.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { canonicalBytes, decodeCanonicalNode, type ForkResult } from "@clockgrove/application";
import { decodeOpaqueId, type PreviewPairHandles } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { PostgreSqlConsolidationStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
import {
  authoringFixture,
  enablePreviewInspection,
  settleAuthoringRules,
} from "./world-owner/authoring.js";
import { originalRainComparison } from "./world-owner/experimental-rain.js";
import { consumeFixtureMeal } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-experimental-rule.journey.postgres.test.ts";
it("re-executes an original rule under its signed newer version on a distinct same-base timeline", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+experimental-rain");
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const pair = await owner.request("/v1/runtime/previews/fork-pair", {
        version: 1,
        ...owner.scope,
        pairId: "original-rain",
        modelCallLimit: 0,
      });
      expect(pair.status).toBe(200);
      const handles = pair.body as PreviewPairHandles;
      const source = await owner.withSqlClient(
        async (db) =>
          (
            await db.query(
              `SELECT branch_timeline_id AS "branchTimelineId", manifest, manifest_hash AS "manifestHash", barrier_pause_ms AS "barrierPauseMs"
         FROM clockgrove.fork_manifests WHERE tenant_id=$1 AND branch_timeline_id=$2`,
              [owner.scope.tenantId, handles.previewTimelineId],
            )
          ).rows[0] as ForkResult,
      );
      const ctx = await authoringFixture(owner, "original-rain", source);
      const { rule, requested, through, first, exact, exactIntent, common, compare } =
        await originalRainComparison(owner, ctx, handles.controlTimelineId);
      const originalReceipts = () =>
        owner.withSqlClient(
          async (db) =>
            (
              await db.query(
                `SELECT command_id,request_hash,encode(sha256(convert_to(result::text,'UTF8')),'hex') AS result_hash
         FROM clockgrove.command_receipts WHERE tenant_id=$1 AND target_address->>'timelineId'=ANY($2::text[])
         ORDER BY command_id COLLATE "C"`,
                [owner.scope.tenantId, [common.previewTimelineId, common.controlTimelineId]],
              )
            ).rows,
        );
      const count = () => owner.sql("SELECT count(*) FROM clockgrove.fork_manifests");
      const priorCount = Number(await count());
      const before = await originalReceipts();
      const experiment = (ruleVersion: number, base?: "retained") =>
        owner.request("/v1/runtime/previews/experiments", {
          ...common,
          originalRunId: requested.runId,
          ruleId: rule.id,
          ruleVersion,
          ...(base ? { base } : {}),
        });
      expect((await experiment(1)).status).toBe(409);
      expect((await experiment(999)).status).toBe(409);
      expect(Number(await count())).toBe(priorCount);
      const run = await experiment(2);
      expect(run, JSON.stringify(run)).toMatchObject({
        status: 200,
        body: {
          label: "experimental",
          original: {
            runId: requested.runId,
            previewCommandId: exact.preview.commandId,
            controlCommandId: exact.control.commandId,
          },
          rule: { ruleId: rule.id, fromVersion: 1, toVersion: 2 },
          result: { stop: "horizon", modelCalls: 0 },
        },
      });
      const alternative = run.body as {
        runId: string;
        previewTimelineId: string;
        controlTimelineId: string;
        result: typeof exact;
      };
      const fresh = {
        ...common,
        previewTimelineId: decodeOpaqueId(alternative.previewTimelineId, "TimelineId"),
        controlTimelineId: decodeOpaqueId(alternative.controlTimelineId, "TimelineId"),
      };
      expect(
        new Set([
          common.previewTimelineId,
          common.controlTimelineId,
          fresh.previewTimelineId,
          fresh.controlTimelineId,
        ]).size,
      ).toBe(4);
      expect(await compare(fresh, alternative.runId, alternative.result)).toMatchObject({
        status: 200,
        body: { mode: "experimental" },
      });
      expect(await compare(common, requested.runId, exact)).toEqual(exactIntent);
      expect(await originalReceipts()).toEqual(before);
      const checkRain = async (
        timeline: typeof common.previewTimelineId,
        version: number,
        stepId: string,
      ) => {
        await withClient(owner.fixture.environment, (client) =>
          settleAuthoringRules(owner, client, {
            ...ctx,
            scope: { ...ctx.scope, timelineId: timeline },
          }),
        );
        const effect = await owner.withSqlClient((db) =>
          db.query(
            `SELECT f.rule_version,f.disposition,e.payload->'kernelEvent' AS fact FROM clockgrove.rule_firings f
            JOIN clockgrove.events e USING(tenant_id,command_id) WHERE f.timeline_id=$1 AND f.rule_id=$2 AND (f.trigger_command_id=$3 OR f.trigger_command_id LIKE $4) AND e.event_type='weather.changed' `,
            [
              timeline,
              rule.id,
              stepId,
              "preview-boundary:" + sha256Hex(canonicalBytes(stepId)) + ":%",
            ],
          ),
        );
        expect(effect.rows.length).toBeGreaterThan(0);
        for (const row of effect.rows as {
          rule_version: number;
          disposition: string;
          fact: unknown;
        }[]) {
          expect(row).toMatchObject({ rule_version: version, disposition: "committed" });
          expect(decodeCanonicalNode(row.fact)).toMatchObject({
            type: "weather.changed",
            payload: { rainIntensity: version * 1000 },
          });
        }
      };
      await checkRain(common.previewTimelineId, 1, exact.preview.commandId);
      await checkRain(fresh.previewTimelineId, 2, alternative.result.preview.commandId);
      const originalEvents = () =>
        owner.withSqlClient(
          async (db) =>
            (
              await db.query(
                `SELECT timeline_id, partition_id, partition_sequence, encode(sha256(event_bytes),'hex') AS digest
           FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=ANY($2::text[])
           ORDER BY timeline_id, partition_id, partition_sequence`,
                [owner.scope.tenantId, [common.previewTimelineId, common.controlTimelineId]],
              )
            ).rows,
        );
      const priorJournals = await originalEvents();
      expect(priorJournals.length).toBeGreaterThan(0);
      const weather = advanceCommand(
        owner.world,
        "move-live-after-experiment",
        BigInt(through),
        null,
      );
      expect(
        (
          await owner.submit({
            ...weather,
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 777 },
          })
        ).status,
      ).toBe(200);
      expect(await experiment(3)).toEqual({ status: 409, body: { error: "branch_base_mismatch" } });
      expect(Number(await count())).toBe(priorCount + 2);
      const mealTime = 8_700_000_000n;
      expect(
        (
          await owner.submit(
            advanceCommand(owner.world, "after-original-cut", mealTime, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          )
        ).status,
      ).toBe(200);
      await consumeFixtureMeal(owner, owner.scope.timelineId, "after-original-meal", mealTime);
      const query = new URLSearchParams(owner.scope);
      await owner.request(`/scene/rule-passes?${query}`, null);
      await owner.request(`/scene/perception-passes?${query}`, null);
      const historical = await experiment(3, "retained");
      expect(historical, JSON.stringify(historical)).toMatchObject({
        status: 200,
        body: {
          label: "experimental",
          rule: { fromVersion: 1, toVersion: 3 },
          result: { stop: "horizon" },
        },
      });
      const later = historical.body as typeof alternative;
      expect(
        new Set([
          common.previewTimelineId,
          common.controlTimelineId,
          fresh.previewTimelineId,
          fresh.controlTimelineId,
          later.previewTimelineId,
          later.controlTimelineId,
        ]).size,
      ).toBe(6);
      await checkRain(
        decodeOpaqueId(later.previewTimelineId, "TimelineId"),
        3,
        later.result.preview.commandId,
      );
      expect(await originalEvents()).toEqual(priorJournals);
      expect(await experiment(3, "retained")).toEqual(historical);
      const retained = await owner.withSqlClient((db) =>
        db.query(
          `SELECT old.barrier_snapshot::text = new.barrier_snapshot::text AS same_snapshot,
          old.manifest->'baseSnapshots'=new.manifest->'baseSnapshots' AS same_artifacts,
          old.manifest->'cognitiveHeads'=new.manifest->'cognitiveHeads' AS same_cognition,
          late.event_id, NOT pg_visible_in_snapshot(late.xmin::text::xid8,new.barrier_snapshot) AS excludes_later_belief
         FROM clockgrove.fork_manifests old JOIN clockgrove.fork_manifests new USING (tenant_id,world_id)
         JOIN clockgrove.cognitive_events late ON (late.tenant_id,late.world_id,late.timeline_id)=(old.tenant_id,old.world_id,old.parent_timeline_id)
         WHERE old.branch_timeline_id=$1 AND new.branch_timeline_id=ANY($2::text[])
           AND late.actor_id='fixture.keeper' AND late.event_type='BeliefRevised'
           AND late.payload->'proposition'->>'subject'='fixture.snack-dish'`,
          [common.previewTimelineId, [later.previewTimelineId, later.controlTimelineId]],
        ),
      );
      expect(retained.rows.length).toBeGreaterThanOrEqual(2);
      for (const row of retained.rows)
        expect(row).toMatchObject({
          same_snapshot: true,
          same_artifacts: true,
          same_cognition: true,
          excludes_later_belief: true,
        });
      const lateBelief = (retained.rows[0] as { event_id: string }).event_id;
      await withClient(owner.fixture.environment, async (client) => {
        const reader = new PostgreSqlConsolidationStore(client);
        for (const timelineId of [
          owner.scope.timelineId,
          common.previewTimelineId,
          later.previewTimelineId,
          later.controlTimelineId,
        ]) {
          const events = await reader.payloads(
            {
              ...owner.scope,
              timelineId: decodeOpaqueId(timelineId, "TimelineId"),
              actorId: "fixture.keeper",
            },
            [lateBelief],
          );
          expect(events.has(lateBelief)).toBe(timelineId === owner.scope.timelineId);
        }
      });
      expect(await experiment(2)).toEqual(run);
      expect(await owner.request("/v1/runtime/previews/fast-forward", requested)).toEqual(first);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-observe') WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      expect(await experiment(2, "retained")).toMatchObject({
        status: 409,
        body: { error: "fork_membership_changed" },
      });
      expect(Number(await count())).toBe(priorCount + 4);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      expect((await experiment(3, "retained")).status).toBe(403);
      expect(Number(await count())).toBe(priorCount + 4);
      expect(
        Number(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject='preview-comparison' AND decision='deny'",
          ),
        ),
      ).toBeGreaterThan(0);
    },
    { modelRoutes: false },
  );
}, 180_000);
