import { decodeCanonicalNode } from "@clockgrove/application";
import { materialWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import { fundedPondFixture } from "./world-owner/funded-pond.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-next-material.journey.postgres.test.ts";
it("stops both physical siblings at the first journaled material event and retains its target for retry", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-stock", {
      inheritOutput: "bounded",
    });
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const { cut, changeset, state, original, applyPond } = await fundedPondFixture(owner);
      const control = await forkFixtureWorld(owner, "material-control");
      await withClient(owner.fixture.environment, applyPond);
      const declaration = {
        version: 1,
        ...owner.scope,
        changesetId: changeset.changesetId,
        controlTimelineId: control.branchTimelineId,
        previewTimelineId: cut.branchTimelineId,
        runId: "first-material",
        target: "next_material_event",
        maxSpanMs: "21600000",
        maxInputs: 1024,
        maxEvents: 4096,
      };
      const advance = (override = {}) =>
        owner.request("/v1/runtime/previews/fast-forward", { ...declaration, ...override });
      expect((await advance({ through: cut.manifest.forkSimulationTime })).status).toBe(400);
      expect(await advance({ action: "prepare" })).toMatchObject({
        status: 200,
        body: { state: "ready" },
      });
      expect(await advance({ action: "pause", expectedControlVersion: 0 })).toMatchObject({
        status: 200,
        body: { state: "paused" },
      });
      expect(await advance()).toMatchObject({ status: 409, body: { error: "branch_run_paused" } });
      expect(await advance({ action: "resume", expectedControlVersion: 1 })).toMatchObject({
        status: 200,
        body: { state: "ready" },
      });
      // Fail after both probes but before the target can be journaled. Neither probe may
      // leave a claim, physical event, dispatch, provider attempt or outward effect.
      const counts = () =>
        owner.sql(`SELECT (SELECT count(*) FROM clockgrove.command_receipts),
         (SELECT count(*) FROM clockgrove.events),(SELECT count(*) FROM clockgrove.event_dispatches),
         (SELECT count(*) FROM clockgrove.agent_runs),(SELECT count(*) FROM clockgrove.effect_intents),
         (SELECT count(*) FROM clockgrove.effect_attempts)`);
      await owner.sql(`CREATE FUNCTION public.hold_material_target() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'target not persisted'; END $$;
         CREATE TRIGGER hold_target BEFORE INSERT ON clockgrove.command_receipts FOR EACH ROW
         WHEN (NEW.command_id LIKE 'trusted:preview-target:%') EXECUTE FUNCTION public.hold_material_target();`);
      const before = await counts();
      expect((await advance()).status).toBe(500);
      expect(await counts()).toBe(before);
      await owner.sql("DROP TRIGGER hold_target ON clockgrove.command_receipts");
      const result = await advance();
      expect(result, JSON.stringify(result)).toMatchObject({
        status: 200,
        body: {
          stop: "material_event",
          control: { stop: "horizon" },
          preview: { stop: "horizon" },
          modelCalls: 0,
        },
      });
      const actual = result.body as {
        through: string;
        control: { commandId: string; simulationTime: string };
        preview: { commandId: string; simulationTime: string };
      };
      expect(actual.control.simulationTime).toBe(actual.through);
      expect(actual.preview.simulationTime).toBe(actual.through);
      expect(BigInt(actual.through)).toBeLessThan(
        BigInt(cut.manifest.forkSimulationTime) + 21_600_000n,
      );
      const recorded = await owner.withSqlClient(
        async (db) =>
          (
            await db.query(
              `SELECT event_type AS type,payload,simulation_time::text AS at FROM clockgrove.events
    WHERE tenant_id=$1 AND command_id=ANY($2::text[]) ORDER BY simulation_time,journal_position`,
              [owner.scope.tenantId, [actual.control.commandId, actual.preview.commandId]],
            )
          ).rows as { type: string; payload: unknown; at: string }[],
      );
      const events = recorded.filter((row) =>
        materialWorldEvent(
          decodeCanonicalNode((row.payload as { kernelEvent: unknown }).kernelEvent) as {
            type: string;
            payload: unknown;
          },
        ),
      );
      expect(events.length).toBeGreaterThan(0);
      expect(events[0]!.at).toBe(actual.through);
      expect(await advance()).toEqual(result);
      expect(await advance({ maxInputs: 3 })).toMatchObject({
        status: 409,
        body: { error: "branch_run_conflict" },
      });
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:preview-target:%' AND status='committed'",
        ),
      ).toBe("1");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:preview-step:%'",
        ),
      ).toBe("2");
      expect(await state(cut.manifest.parentTimelineId)).toEqual(original);
      const bounded = await fundedPondFixture(owner, "bounded-material");
      const boundedControl = await forkFixtureWorld(owner, "bounded-material-control");
      await withClient(owner.fixture.environment, bounded.applyPond);
      const refused = await advance({
        runId: "bounded",
        previewTimelineId: bounded.cut.branchTimelineId,
        controlTimelineId: boundedControl.branchTimelineId,
        maxInputs: 1,
        maxEvents: 1,
      });
      expect(refused, JSON.stringify(refused)).toMatchObject({
        status: 200,
        body: { stop: "kernel_budget", control: { eventCount: 0 }, preview: { eventCount: 0 } },
      });
      const settledAt = BigInt(cut.manifest.forkSimulationTime) + 1_000n;
      expect(
        (
          await owner.submit(
            advanceCommand(owner.world, "settle-opening-decisions", settledAt, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          )
        ).status,
      ).toBe(200);
      expect(
        (await owner.request("/scene/rule-passes?" + new URLSearchParams(owner.scope), null)).body,
      ).toEqual({ settled: true });
      await owner.request("/scene/perception-passes?" + new URLSearchParams(owner.scope), null);
      const quiet = await fundedPondFixture(owner, "quiet-material");
      const quietControl = await forkFixtureWorld(owner, "quiet-material-control");
      await withClient(owner.fixture.environment, quiet.applyPond);
      const empty = await advance({
        runId: "quiet",
        previewTimelineId: quiet.cut.branchTimelineId,
        controlTimelineId: quietControl.branchTimelineId,
        maxSpanMs: "1",
      });
      expect(empty, JSON.stringify(empty)).toMatchObject({
        status: 200,
        body: {
          stop: "span_limit",
          through: (settledAt + 1n).toString(),
          control: { stop: "horizon" },
          preview: { stop: "horizon" },
        },
      });
    },
    { modelRoutes: false, ruleExecution: "on" },
  );
}, 120000);
