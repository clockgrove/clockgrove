// test-tier: 2
// test-seconds: 20
// test-claim: Two funded paired intervals link through genuine receipts and match the continuously
//   advanced siblings' endpoint metrics.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import type { ComparedCausalEvents } from "@clockgrove/contracts";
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

const file = "apps/runtime/test/preview-linked-steps.journey.postgres.test.ts";
it("joins two authenticated funded intervals and reproduces the continuous pair's measured physical outcomes", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-stock", {
      inheritOutput: "bounded",
    });
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const setup = async (name: string) => {
        const { cut, changeset, applyPond } = await fundedPondFixture(owner, name);
        const control = await forkFixtureWorld(owner, name + "-unchanged");
        await withClient(owner.fixture.environment, applyPond);
        return {
          base: BigInt(cut.manifest.forkSimulationTime),
          pair: {
            version: 1,
            ...owner.scope,
            changesetId: changeset.changesetId,
            previewTimelineId: cut.branchTimelineId,
            controlTimelineId: control.branchTimelineId,
          },
        };
      };
      const split = await setup("split");
      const continuous = await setup("continuous");
      expect(split.base).toBe(continuous.base);
      const middle = (split.base + 10_800_000n).toString();
      const end = (split.base + 21_600_000n).toString();
      const advance = (pair: typeof split.pair, runId: string, through: string, options = {}) =>
        owner.request("/v1/runtime/previews/fast-forward", {
          ...pair,
          runId,
          through,
          maxInputs: 1024,
          maxEvents: 4096,
          ...options,
        });
      const completed = async (response: ReturnType<typeof advance>, at: string) => {
        const result = await response;
        expect(result, JSON.stringify(result)).toMatchObject({
          status: 200,
          body: {
            through: at,
            stop: "horizon",
            control: { simulationTime: at },
            preview: { simulationTime: at },
            modelCalls: 0,
          },
        });
        return result.body as {
          control: { commandId: string };
          preview: { commandId: string };
          through: string;
        };
      };
      const first = await completed(advance(split.pair, "three", middle), middle);
      const checkpoint = await completed(
        advance(split.pair, "checkpoint", middle, { previousRunId: "three" }),
        middle,
      );
      expect(checkpoint).toMatchObject({ control: { eventCount: 0 }, preview: { eventCount: 0 } });
      const link = { previousRunId: "checkpoint", maxSpanMs: "10800000" };
      const refused = { status: 409, body: { error: "branch_run_conflict" } };
      expect(await advance(continuous.pair, "other-pair", end, link)).toEqual(refused);
      expect(
        await advance(split.pair, "missing-source", end, { previousRunId: "unknown" }),
      ).toEqual(refused);
      const prepared = await advance(split.pair, "six", end, { ...link, action: "prepare" });
      expect(prepared).toMatchObject({ status: 200, body: { state: "ready", controlVersion: 0 } });
      const second = await completed(advance(split.pair, "six", end, link), end);
      expect(second.control.commandId).not.toBe(first.control.commandId);
      expect(second.preview.commandId).not.toBe(first.preview.commandId);
      expect(await completed(advance(split.pair, "six", end, link), end)).toEqual(second);
      expect(await advance(split.pair, "stale", end, link)).toEqual(refused);
      const whole = await completed(advance(continuous.pair, "six", end), end);
      const causal = async (step: typeof first, runId: string) => {
        const result = await owner.request("/v1/runtime/previews/compare", {
          ...split.pair,
          section: "causal-events",
          runId,
          through: step.through,
          limit: 100,
          controlCommandId: step.control.commandId,
          previewCommandId: step.preview.commandId,
        });
        expect(result, JSON.stringify(result)).toMatchObject({
          status: 200,
          body: { section: "causal-events", nextCursor: null },
        });
        return (result.body as ComparedCausalEvents).differences;
      };
      const initial = await causal(first, "three");
      expect(await causal(checkpoint, "checkpoint")).toEqual([]);
      const linked = await causal(second, "six");
      expect(initial.some((x) => x.identity.type === "resource.transferred" && x.preview)).toBe(
        true,
      );
      expect(linked.some((x) => x.identity.type === "resource.transferred")).toBe(false);
      const tail = await owner.withSqlClient((db) =>
        db.query(
          `SELECT command_id,result#>>'{events,-1,partitionSequence}' AS sequence FROM clockgrove.command_receipts
         WHERE tenant_id=$1 AND command_id=ANY($2::text[])`,
          [owner.scope.tenantId, [first.control.commandId, first.preview.commandId]],
        ),
      );
      const starts = new Map(
        (tail.rows as { command_id: string; sequence: string }[]).map((row) => [
          row.command_id,
          BigInt(row.sequence),
        ]),
      );
      expect(starts.get(first.control.commandId)).not.toBe(starts.get(first.preview.commandId));
      const sources = linked.flatMap((x) =>
        [x.control, x.preview].filter((x) => x !== null).map((x) => x.eventId),
      );
      expect(sources.length).toBeGreaterThan(0);
      const retained = await owner.withSqlClient((db) =>
        db.query(
          `SELECT timeline_id,partition_sequence::text AS sequence FROM clockgrove.events WHERE tenant_id=$1 AND event_id=ANY($2::text[])`,
          [owner.scope.tenantId, sources],
        ),
      );
      expect(retained.rows).toHaveLength(sources.length);
      for (const row of retained.rows as { timeline_id: string; sequence: string }[]) {
        const arm =
          row.timeline_id === split.pair.controlTimelineId ? first.control : first.preview;
        expect(BigInt(row.sequence)).toBeGreaterThan(starts.get(arm.commandId)!);
      }
      const metrics = async (
        pair: typeof split.pair,
        step: typeof first,
        runId: string,
        resourceHolderId: string,
      ) => {
        const answer = await owner.request("/v1/runtime/previews/compare", {
          ...pair,
          section: "partition-metrics",
          resourceHolderId,
          runId,
          through: step.through,
          controlCommandId: step.control.commandId,
          previewCommandId: step.preview.commandId,
        });
        expect(answer, JSON.stringify(answer)).toMatchObject({
          status: 200,
          body: { section: "partition-metrics", status: "changed", through: step.through },
        });
        return answer.body;
      };
      expect(await metrics(split.pair, checkpoint, "checkpoint", "pond-1")).toEqual(
        await metrics(split.pair, first, "three", "pond-1"),
      );
      for (const holder of ["pond-1", "fixture.household-water"]) {
        const measured = await metrics(split.pair, second, "six", holder);
        expect(measured).toEqual(await metrics(continuous.pair, whole, "six", holder));
        if (holder === "pond-1")
          expect(measured).toMatchObject({
            preview: { holder: { kind: "water", quantity: "500" } },
            control: { holder: null },
          });
      }
      expect(
        await owner.request("/v1/runtime/previews/compare", {
          ...split.pair,
          runId: "six",
          section: "partition-metrics",
          through: end,
          controlCommandId: first.control.commandId,
          previewCommandId: second.preview.commandId,
        }),
      ).toEqual({ status: 200, body: { label: "consequence", status: "unavailable" } });
      const emptyWindow = await owner.request("/v1/runtime/previews/fast-forward", {
        ...continuous.pair,
        runId: "next",
        previousRunId: "six",
        target: "next_material_event",
        maxSpanMs: "1",
        maxInputs: 1024,
        maxEvents: 4096,
      });
      const capped = (BigInt(end) + 1n).toString();
      expect(emptyWindow, JSON.stringify(emptyWindow)).toMatchObject({
        status: 200,
        body: {
          stop: "span_limit",
          through: capped,
          control: { simulationTime: capped },
          preview: { simulationTime: capped },
        },
      });
      const controlHead = () =>
        owner.sql(
          `SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${split.pair.controlTimelineId}' AND space_id='${owner.scope.spaceId}'`,
        );
      const beforeEdit = await controlHead();
      const weather = advanceCommand(owner.world, "split-weather", BigInt(end), null);
      expect(
        (
          await owner.submit(
            {
              ...weather,
              type: "world.weather.set",
              target: { ...weather.target, timelineId: split.pair.previewTimelineId },
              payload: { schemaVersion: 2, rainIntensity: 3000 },
            },
            { timelineId: split.pair.previewTimelineId },
          )
        ).status,
      ).toBe(200);
      expect(
        await advance(split.pair, "after-edit", (BigInt(end) + 1000n).toString(), {
          previousRunId: "six",
        }),
      ).toEqual(refused);
      expect(
        await advance(split.pair, "not-admitted", end, { ...link, action: "prepare" }),
      ).toEqual(refused);
      expect(await advance(split.pair, "six", end, { ...link, action: "prepare" })).toEqual(
        prepared,
      );
      expect(await controlHead()).toEqual(beforeEdit);
      expect(await completed(advance(split.pair, "six", end, link), end)).toEqual(second);
    },
    { modelRoutes: false },
  );
}, 180_000);
