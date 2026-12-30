// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: The same funded pond changeset exhausts a nearby donor, changing the keeper's
//   recorded choice in the authorized paired comparison.
import type { ForkResult } from "@clockgrove/application";
import { decodeCanonicalNode } from "@clockgrove/application";
import type { ComparedCausalEvents, PreviewPairHandles } from "@clockgrove/contracts";
import { restoreNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  advanceCommand,
  DONOR_CHOICE_CONCEPTION_INTERVAL_MS,
  withClient,
} from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { fundedPondFixture, stock } from "./world-owner/funded-pond.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-funded-choice.journey.postgres.test.ts";
it("compares the first keeper decision after the pond exhausts its finite donor", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-donor-choice");
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const createPair = (pairId = "funded-choice", modelCallLimit?: number) =>
        owner.request("/v1/runtime/previews/fork-pair", {
          version: 1,
          ...owner.scope,
          pairId,
          modelCallLimit,
        });
      const created = await createPair();
      expect(created, JSON.stringify(created)).toEqual({
        status: 200,
        body: {
          version: 1,
          pairId: "funded-choice",
          previewTimelineId: expect.any(String),
          controlTimelineId: expect.any(String),
        },
      });
      const handles = created.body as PreviewPairHandles;
      const both = await owner.withSqlClient(
        async (db) =>
          (
            await db.query(
              `SELECT branch_timeline_id AS "branchTimelineId",manifest,manifest_hash AS "manifestHash",barrier_pause_ms AS "barrierPauseMs",barrier_snapshot::text AS barrier
           FROM clockgrove.fork_manifests WHERE tenant_id=$1 AND branch_timeline_id=ANY($2::text[])`,
              [owner.scope.tenantId, [handles.previewTimelineId, handles.controlTimelineId]],
            )
          ).rows as (ForkResult & { barrier: string })[],
      );
      expect(both).toHaveLength(2);
      expect(both[0]!.barrier).toBe(both[1]!.barrier);
      const edit = both.find((f) => f.branchTimelineId === handles.previewTimelineId)!;
      const { cut, changeset, available, applyPond, state, donor } = await fundedPondFixture(
        owner,
        "funded-choice",
        edit,
      );
      expect(both.map((side) => side.manifest.modelCallLimit ?? 0)).toEqual([0, 0]);
      const other = await createPair("same-cut-other-pair");
      expect(other).toMatchObject({ status: 200 });
      const fundedPair = await createPair("one-call-each", 1);
      expect(fundedPair).toMatchObject({ status: 200 });
      expect(await createPair("one-call-each", 1)).toEqual(fundedPair);
      expect(await createPair("one-call-each", 2)).toMatchObject({
        status: 409,
        body: { error: "fork_request_conflict" },
      });
      const funded = fundedPair.body as PreviewPairHandles;
      expect(
        await owner.sql(`SELECT string_agg(fm.manifest->>'modelCallLimit',',') FROM clockgrove.fork_manifests fm
        WHERE fm.branch_timeline_id IN ('${funded.previewTimelineId}','${funded.controlTimelineId}')`),
      ).toBe("1,1");
      const liveTarget = BigInt(edit.manifest.forkSimulationTime) + 1000n;
      expect(
        (
          await owner.submit(
            advanceCommand(owner.world, "live-after-pair", liveTarget, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          )
        ).status,
      ).toBe(200);
      expect(await createPair()).toEqual(created);
      expect(available).toBe(500);
      await withClient(owner.fixture.environment, applyPond);
      expect(stock(await state(cut.branchTimelineId), donor)).toBe(0);
      const through = (BigInt(cut.manifest.forkSimulationTime) + 21600000n).toString();
      const pair = {
        version: 1,
        ...owner.scope,
        changesetId: changeset.changesetId,
        previewTimelineId: cut.branchTimelineId,
        controlTimelineId: handles.controlTimelineId,
        through,
      };
      expect(
        await owner.request("/v1/runtime/previews/fast-forward", {
          ...pair,
          controlTimelineId: (other.body as PreviewPairHandles).controlTimelineId,
          runId: "different-registered-control",
        }),
      ).toEqual({ status: 409, body: { error: "branch_base_mismatch" } });
      const advanced = await owner.request("/v1/runtime/previews/fast-forward", {
        ...pair,
        runId: "funded-choice",
        maxInputs: 1024,
        maxEvents: 4096,
      });
      expect(advanced, JSON.stringify(advanced)).toMatchObject({
        status: 200,
        body: { stop: "horizon" },
      });
      const recorded = advanced.body as {
        control: { commandId: string };
        preview: { commandId: string };
      };
      const compare = (section: string, extra: Record<string, unknown> = {}) =>
        owner.request("/v1/runtime/previews/compare", {
          ...pair,
          section,
          previewCommandId: recorded.preview.commandId,
          controlCommandId: recorded.control.commandId,
          ...extra,
        });
      expect(await compare("intent")).toMatchObject({
        status: 200,
        body: {
          section: "intent",
          status: "ready",
          intended: {
            label: "intended",
            summary: "Create a pond with a still image and 500 units of water.",
            operations: [
              { opId: "pond", action: "create", target: "entity", subject: { id: "pond-1" } },
              { opId: "area", action: "create", target: "space", subject: { id: "pond-area" } },
              {
                opId: "still",
                action: "create",
                target: "asset-binding",
                subject: { id: "binding.pond" },
              },
              { opId: "water", action: "seed", target: "resource", subject: { id: "pond-1" } },
            ],
          },
          hypotheses: { label: "hypothesis" },
        },
      });
      const decision = () => compare("first-decision", { actorId: "fixture.keeper" });
      const changed = await decision();
      expect(changed, JSON.stringify(changed)).toEqual({
        status: 200,
        body: {
          label: "consequence",
          status: "changed",
          actorId: "fixture.keeper",
          simulationTime: cut.manifest.forkSimulationTime,
          preview: { kind: "stay", targetObjectId: null },
          control: { kind: "seek-water", targetObjectId: donor },
        },
      });
      const causal = (extra: Record<string, unknown> = {}) => compare("causal-events", extra);
      const page = await causal();
      expect(page, JSON.stringify(page)).toMatchObject({
        status: 200,
        body: { label: "consequence", section: "causal-events", status: "changed", through },
      });
      const { differences } = page.body as ComparedCausalEvents;
      expect(differences).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            change: "added",
            control: null,
            identity: expect.objectContaining({ type: "resource.transferred" }),
          }),
        ]),
      );
      expect(differences.some((row) => row.control && row.preview)).toBe(true);
      const transfer = differences.find(
        (row) => row.change === "added" && row.identity.type === "resource.transferred",
      );
      expect(transfer).toMatchObject({
        control: null,
        payloadChanged: null,
        identity: {
          simulationTime: cut.manifest.forkSimulationTime,
          type: "resource.transferred",
          actorId: donor,
          targetId: "pond-1",
          occurrence: 0,
        },
        preview: { parents: [] },
      });
      const source = await owner.withSqlClient((db) =>
        db.query(
          "SELECT payload->'kernelEvent' AS event FROM clockgrove.events WHERE timeline_id=$1 AND event_id=$2",
          [cut.branchTimelineId, transfer!.preview!.eventId],
        ),
      );
      expect(decodeCanonicalNode((source.rows[0] as { event: unknown }).event)).toMatchObject({
        type: "resource.transferred",
        payload: { fromObjectId: donor, toObjectId: "pond-1", kind: "water", quantity: 500 },
      });
      const first = await causal({ limit: 1 });
      const cursor = (first.body as ComparedCausalEvents).nextCursor;
      expect(cursor).toMatch(/^[0-9a-f]{64}:1$/u);
      expect((first.body as ComparedCausalEvents).differences).toEqual(differences.slice(0, 1));
      const next = await causal({ limit: 1, cursor });
      expect((next.body as ComparedCausalEvents).differences).toEqual(differences.slice(1, 2));
      expect((await causal({ cursor: `${"0".repeat(64)}:1` })).status).toBe(400);
      expect((await causal({ limit: 101 })).status).toBe(400);
      // This pack checks conception daily (the reference pack's cadence is 15 days). Cross the next
      // actual check on both siblings and independently count the named streams in their stored
      // documents.
      const counters = async () =>
        owner.withSqlClient(async (db) => {
          const { rows } = await db.query(
            "SELECT timeline_id,document FROM clockgrove.partition_states WHERE tenant_id=$1 AND world_id=$2 AND space_id=$3 AND timeline_id=ANY($4::text[])",
            [
              pair.tenantId,
              pair.worldId,
              pair.spaceId,
              [pair.controlTimelineId, pair.previewTimelineId],
            ],
          );
          return Object.fromEntries(
            rows.map((value) => {
              const row = value as { timeline_id: string; document: unknown };
              const doc = decodeCanonicalNode(row.document) as { randomState: string };
              return [
                row.timeline_id,
                Object.values(restoreNamedRandomState(doc.randomState)).reduce(
                  (sum, stream) => sum + stream.draws,
                  0n,
                ),
              ];
            }),
          ) as Record<string, bigint>;
        });
      const before = await counters();
      const interval = DONOR_CHOICE_CONCEPTION_INTERVAL_MS;
      const target = ((BigInt(through) / interval + 1n) * interval).toString();
      const nextInput = {
        ...pair,
        through: target,
        runId: "first-conception",
        previousRunId: "funded-choice",
        maxInputs: 1024,
        maxEvents: 4096,
      };
      const advanceNext = () => owner.request("/v1/runtime/previews/fast-forward", nextInput);
      const nextStep = await advanceNext();
      expect(nextStep, JSON.stringify(nextStep)).toMatchObject({
        status: 200,
        body: { stop: "horizon" },
      });
      const ids = nextStep.body as typeof recorded;
      const after = await counters();
      const difference = (id: string) => {
        const draws = after[id]! - before[id]!;
        expect(draws).toBeGreaterThan(0n);
        return draws.toString();
      };
      const expected = {
        control: difference(pair.controlTimelineId),
        preview: difference(pair.previewTimelineId),
      };
      const nextEvidence = () =>
        compare("execution-evidence", {
          runId: nextInput.runId,
          through: target,
          controlCommandId: ids.control.commandId,
          previewCommandId: ids.preview.commandId,
        });
      const observation = await nextEvidence();
      expect(observation).toMatchObject({ status: 200, body: { windowRandomDraws: expected } });
      expect(await advanceNext()).toEqual(nextStep);
      expect(await counters()).toEqual(after);
      expect(await nextEvidence()).toEqual(observation);
      expect(await compare("execution-evidence")).toMatchObject({
        status: 200,
        body: { windowRandomDraws: { control: "0", preview: "0" } },
      });
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      expect(await causal()).toEqual({
        status: 200,
        body: { label: "consequence", status: "withheld" },
      });
      expect(await decision()).toEqual({
        status: 200,
        body: { label: "consequence", status: "withheld" },
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
