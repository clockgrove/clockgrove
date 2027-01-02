// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 16
// test-claim: Matched forks resume a partial paired advance and reproduce their historical stock
//   and survival measures after later mutations
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import { fundedPondFixture, stock } from "./world-owner/funded-pond.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-paired-run.journey.postgres.test.ts";

it("pauses and recovers paired physical advances of a funded pond and its control", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-stock");
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const { cut, scope, state, original, donor, changeset, applyPond } =
        await fundedPondFixture(owner);
      const control = await forkFixtureWorld(owner, "pond-control");
      await withClient(owner.fixture.environment, applyPond);
      const through = BigInt(cut.manifest.forkSimulationTime) + 21_600_000n;
      const pairedRequest = {
        version: 1,
        ...owner.scope,
        changesetId: changeset.changesetId,
        controlTimelineId: control.branchTimelineId,
        previewTimelineId: cut.branchTimelineId,
        runId: "six-hours",
        through: (through + 1n).toString(),
        maxInputs: 1024,
        maxEvents: 4096,
        maxSpanMs: "21600000",
      };
      const advancePair = (override = {}) =>
        owner.request("/v1/runtime/previews/fast-forward", { ...pairedRequest, ...override });
      const cancelledRun = (action: string, expectedControlVersion?: number) =>
        advancePair({ runId: "cancelled", action, expectedControlVersion });
      const terminal = await cancelledRun("prepare");
      expect(terminal, JSON.stringify(terminal)).toMatchObject({
        status: 200,
        body: { state: "ready", controlVersion: 0 },
      });
      const paused = await cancelledRun("pause", 0);
      expect(paused).toMatchObject({ status: 200, body: { state: "paused", controlVersion: 1 } });
      expect(await cancelledRun("advance")).toEqual({
        status: 409,
        body: { error: "branch_run_paused" },
      });
      expect(await cancelledRun("resume", 1)).toMatchObject({
        status: 200,
        body: { state: "ready", controlVersion: 2 },
      });
      expect(await cancelledRun("cancel", 2)).toMatchObject({
        status: 200,
        body: { state: "cancelled", controlVersion: 3 },
      });
      expect(await cancelledRun("advance")).toEqual({
        status: 409,
        body: { error: "branch_run_cancelled" },
      });
      expect(await cancelledRun("pause", 0)).toEqual(paused);
      expect(await cancelledRun("prepare")).toEqual(terminal);
      expect(await advancePair({ runId: "cancelled", maxInputs: 5 })).toEqual({
        status: 409,
        body: { error: "branch_run_conflict" },
      });
      const steps = await owner.withSqlClient((db) =>
        db.query(
          `SELECT command_id FROM clockgrove.command_receipts
             WHERE tenant_id=$1 AND target_address->>'timelineId'=ANY($2::text[]) AND command_id LIKE 'trusted:preview-step:%'`,
          [scope.tenantId, [control.branchTimelineId, cut.branchTimelineId]],
        ),
      );
      expect(steps.rows).toEqual([]);
      // A refused bounded step cannot leave a continuation for a later clock activation to spend.
      const bounded = await advancePair({ runId: "one-input", maxInputs: 1 });
      expect(bounded, JSON.stringify(bounded)).toMatchObject({
        status: 200,
        body: {
          stop: "kernel_budget",
          control: { stop: "kernel_budget", eventCount: 0 },
          preview: { stop: "kernel_budget", eventCount: 0 },
        },
      });
      expect(await advancePair({ runId: "one-input", maxInputs: 1 })).toEqual(bounded);
      // Hold only the preview state. The control can commit, but the ordinary lock timeout
      // interrupts its sibling before it writes. A public retry must reuse the first receipt.
      expect(await advancePair({ action: "prepare" })).toMatchObject({
        status: 200,
        body: { state: "ready" },
      });
      const committedSteps = () =>
        owner.withSqlClient((db) =>
          db.query(
            `SELECT command_id,target_address->>'timelineId' AS timeline,
          encode(command_bytes,'hex') AS bytes FROM clockgrove.command_receipts WHERE tenant_id=$1
            AND target_address->>'timelineId'=ANY($2::text[]) AND command_id LIKE 'trusted:preview-step:%' AND status='committed'`,
            [scope.tenantId, [cut.branchTimelineId, control.branchTimelineId]],
          ),
        );
      await owner.withSqlClient(async (db) => {
        await db.query("BEGIN");
        try {
          const lock = await db.query(
            "SELECT 1 FROM clockgrove.partition_states WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 FOR UPDATE",
            [scope.tenantId, scope.worldId, cut.branchTimelineId, scope.spaceId],
          );
          expect(lock.rows).toHaveLength(1);
          const interrupted = await advancePair();
          expect(interrupted, JSON.stringify(interrupted)).toMatchObject({
            status: 500,
            body: { error: "world_command_failed" },
          });
        } finally {
          await db.query("ROLLBACK");
        }
      });
      const partial = await committedSteps();
      expect(partial.rows).toMatchObject([{ timeline: control.branchTimelineId }]);
      expect(await advancePair({ runId: "after-partial", previousRunId: "six-hours" })).toEqual({
        status: 409,
        body: { error: "branch_run_conflict" },
      });
      expect(await advancePair({ action: "pause", expectedControlVersion: 0 })).toMatchObject({
        status: 200,
        body: { state: "paused", controlVersion: 1 },
      });
      expect(await advancePair()).toEqual({ status: 409, body: { error: "branch_run_paused" } });
      expect((await committedSteps()).rows).toEqual(partial.rows);
      expect(await advancePair({ action: "resume", expectedControlVersion: 1 })).toMatchObject({
        status: 200,
        body: { state: "ready", controlVersion: 2 },
      });
      const completed = await advancePair();
      expect(completed, JSON.stringify(completed)).toMatchObject({
        status: 200,
        body: {
          stop: "span_limit",
          through: through.toString(),
          control: { stop: "horizon", simulationTime: through.toString() },
          preview: { stop: "horizon", simulationTime: through.toString() },
          modelCalls: 0,
        },
      });
      const resumed = await committedSteps();
      expect(resumed.rows).toHaveLength(2);
      expect(resumed.rows).toContainEqual(partial.rows[0]);
      expect(await advancePair()).toEqual(completed);
      expect(await advancePair({ action: "cancel", expectedControlVersion: 2 })).toEqual({
        status: 409,
        body: { error: "branch_run_complete" },
      });
      const recorded = completed.body as {
        control: { commandId: string; eventCount: number };
        preview: { commandId: string; eventCount: number };
      };
      const compare = (section: string, request: Record<string, unknown> = {}) =>
        owner.request("/v1/runtime/previews/compare", {
          version: 1,
          section,
          ...owner.scope,
          previewTimelineId: cut.branchTimelineId,
          controlTimelineId: control.branchTimelineId,
          changesetId: changeset.changesetId,
          through: through.toString(),
          previewCommandId: recorded.preview.commandId,
          controlCommandId: recorded.control.commandId,
          ...request,
        });
      expect(await compare("first-decision", { actorId: "fixture.keeper" })).toEqual({
        status: 200,
        body: { label: "consequence", status: "unchanged" },
      });
      const metrics = (resourceHolderId: string, extra: Record<string, unknown> = {}) =>
        compare("partition-metrics", { resourceHolderId, ...extra });
      const pond = await metrics("pond-1");
      const controlState = await state(control.branchTimelineId);
      const pondState = await state(cut.branchTimelineId);
      const measured = (world: WorldState) => ({
        rainIntensityBp: world.weather.rainIntensity,
        livingPopulation: world.lifecycle!.entries.filter((entry) => entry.death === null).length,
        resources: Object.fromEntries(
          ["food", "water"].map((kind) => [
            kind,
            String(
              world.entities.reduce(
                (total, entity) =>
                  total + (entity.resource?.kind === kind ? entity.resource.quantity : 0),
                0,
              ),
            ),
          ]),
        ),
      });
      expect(pond, JSON.stringify(pond)).toEqual({
        status: 200,
        body: {
          label: "consequence",
          section: "partition-metrics",
          status: "changed",
          through: through.toString(),
          control: { ...measured(controlState), holder: null },
          preview: { ...measured(pondState), holder: { kind: "water", quantity: "500" } },
        },
      });
      // The edit moves water to a new holder. The paired worlds retain equal totals.
      expect(await compare("partition-metrics")).toEqual({
        status: 200,
        body: {
          label: "consequence",
          section: "partition-metrics",
          status: "unchanged",
          through: through.toString(),
          control: measured(controlState),
          preview: measured(pondState),
        },
      });
      expect(stock(controlState, donor)! - stock(pondState, donor)!).toBe(500);
      expect(await metrics(donor)).toMatchObject({
        status: 200,
        body: {
          control: { holder: { kind: "water", quantity: String(stock(controlState, donor)) } },
          preview: { holder: { kind: "water", quantity: String(stock(pondState, donor)) } },
        },
      });
      expect(await metrics("pond-1", { controlCommandId: recorded.preview.commandId })).toEqual({
        status: 200,
        body: { label: "consequence", status: "unavailable" },
      });
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject='preview-comparison' AND decision='allow' AND reason_code='served'",
        ),
      ).toBe("5");
      const execution = await compare("execution-evidence");
      const streams = control.manifest.randomState.find(
        (row) => row.partitionId === control.manifest.partitionHeads[0]!.partitionId,
      )!.streams;
      expect(execution).toMatchObject({
        status: 200,
        body: {
          section: "execution-evidence",
          control: { committedEvents: recorded.control.eventCount },
          preview: { committedEvents: recorded.preview.eventCount },
          forkRandomness: {
            namedStreams: streams.length,
            previousDraws: streams
              .reduce((sum, stream) => sum + BigInt(stream.draws), 0n)
              .toString(),
          },
          authoringPreparation: { status: "withheld" },
          dispatchIntents: { status: "withheld" },
          simulatedEffects: { status: "withheld" },
          simulationCostMicrousd: { status: "withheld" },
          windowRandomDraws: { control: "0", preview: "0" },
        },
      });
      const intent = await compare("intent");
      expect(intent).toMatchObject({
        status: 200,
        body: {
          section: "intent",
          status: "ready",
          intended: {
            label: "intended",
            changesetId: changeset.changesetId,
            summary: changeset.intentSummary,
            changesetHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
            operations: expect.arrayContaining([
              { opId: "pond", action: "create", target: "entity", subject: { id: "pond-1" } },
              { opId: "area", action: "create", target: "space", subject: { id: "pond-area" } },
              {
                opId: "still",
                action: "create",
                target: "asset-binding",
                subject: { id: "binding.pond" },
              },
              {
                opId: changeset.operations[0]!.opId,
                action: "seed",
                target: "resource",
                subject: expect.any(Object),
              },
            ]),
          },
          hypotheses: {
            label: "hypothesis",
            source: changeset.source,
            assumptions: [],
            expectedEffects: [],
            risks: [],
          },
        },
      });
      expect(await compare("intent", { controlCommandId: recorded.preview.commandId })).toEqual({
        status: 200,
        body: { label: "consequence", status: "unavailable" },
      });
      const physical = (paging: Record<string, unknown> = {}) => compare("physical-diff", paging);
      const fullPage = await physical();
      expect(fullPage, JSON.stringify(fullPage.body)).toMatchObject({
        status: 200,
        body: {
          section: "physical-diff",
          status: "changed",
          nextCursor: null,
          rows: expect.arrayContaining([
            expect.objectContaining({
              kind: "space",
              id: "pond-area",
              change: "added",
              control: null,
            }),
            expect.objectContaining({
              kind: "entity",
              id: "pond-1",
              change: "added",
              control: null,
              preview: expect.objectContaining({ space: "pond-area" }),
            }),
            expect.objectContaining({ kind: "asset-binding", id: "binding.pond", change: "added" }),
            expect.objectContaining({
              kind: "component",
              change: "added",
              preview: expect.objectContaining({ object: "pond-1", quantity: "500" }),
            }),
          ]),
        },
      });
      const firstPage = await physical({ limit: 1 });
      const first = firstPage.body as { rows: unknown[]; nextCursor: string };
      expect(first.rows).toHaveLength(1);
      expect(first.nextCursor).toMatch(/^[a-f0-9]{64}:1$/u);
      const next = await physical({ cursor: first.nextCursor });
      expect(next.body).toMatchObject({ nextCursor: null });
      expect([...first.rows, ...(next.body as { rows: unknown[] }).rows]).toEqual(
        (fullPage.body as { rows: unknown[] }).rows,
      );
      expect((await physical({ limit: 101 })).status).toBe(400);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      expect(await compare("intent")).toEqual({
        status: 200,
        body: { label: "consequence", status: "withheld" },
      });
      expect(await metrics("pond-1")).toEqual({
        status: 200,
        body: { label: "consequence", status: "withheld" },
      });
      expect(await compare("execution-evidence")).toEqual({
        status: 200,
        body: { label: "consequence", status: "withheld" },
      });
      expect(await physical({ cursor: first.nextCursor })).toEqual({
        status: 200,
        body: { label: "consequence", status: "withheld" },
      });
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["private_cognition"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      expect(await metrics("pond-1")).toEqual({
        status: 403,
        body: { error: "authorization_refused" },
      });
      await enablePreviewInspection(owner);
      const events = await compare("causal-events");
      expect(events).toMatchObject({
        status: 200,
        body: { section: "causal-events", status: "changed" },
      });
      const later = advanceCommand(owner.world, "pond-after-comparison", through, null);
      expect(
        (
          await owner.submit(
            {
              ...later,
              type: "world.weather.set",
              target: { ...later.target, timelineId: cut.branchTimelineId },
              payload: { schemaVersion: 2, rainIntensity: 4000 },
            },
            { timelineId: cut.branchTimelineId },
          )
        ).status,
      ).toBe(200);
      expect(await compare("execution-evidence")).toEqual(execution);
      expect(await metrics("pond-1")).toEqual(pond);
      expect(await physical()).toEqual(fullPage);
      expect(await compare("causal-events")).toEqual(events);
      expect(await state(cut.manifest.parentTimelineId)).toEqual(original);
    },
    { modelRoutes: false },
  );
}, 180_000);
