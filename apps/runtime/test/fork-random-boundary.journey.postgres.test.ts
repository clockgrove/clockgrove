// test-tier: 2
// test-seconds: 15
// test-claim: Forks before and after a native lifecycle random event inherit its exact stream state
//   and advance independently.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { restoreNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/fork-random-boundary.journey.postgres.test.ts";
it("inherits the exact random stream on either side of conception and advances only the addressed timeline", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      // The reference walk-crossings scenario pins its first conception to this instant.
      const boundary = 9_072_000_000n;
      const advance = async (timelineId: string, id: string, through: bigint) => {
        const command = advanceCommand(owner.world, id, through, null, {
          maxInputs: 1024,
          maxEvents: 4096,
        });
        const response = await owner.submit(
          {
            ...command,
            target: { ...command.target, timelineId: decodeOpaqueId(timelineId, "TimelineId") },
          },
          { timelineId },
        );
        expect(response.status, JSON.stringify(response.body)).toBe(200);
      };
      const settle = async () => {
        const query = new URLSearchParams(owner.scope);
        expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
          settled: true,
        });
        await owner.request(`/scene/perception-passes?${query}`, null);
      };
      const state = async (timelineId: string) => {
        const document = JSON.parse(
          await owner.sql(`SELECT document FROM clockgrove.partition_states
        WHERE timeline_id='${timelineId}' AND space_id='${owner.scope.spaceId}'`),
        );
        return restoreNamedRandomState(
          (decodeCanonicalNode(document) as { randomState: string }).randomState,
        );
      };
      const lifecycle = (cut: Awaited<ReturnType<typeof forkFixtureWorld>>) =>
        cut.manifest.randomState
          .find(
            (row) =>
              row.partitionId ===
              cut.manifest.partitionHeads.find((head) => head.spaceId === owner.scope.spaceId)!
                .partitionId,
          )!
          .streams.find((stream) => stream.name === "lifecycle")!;
      // Fork the settled birth cut before the first random event.
      await settle();
      const before = await forkFixtureWorld(owner, "before-random-event");
      expect(lifecycle(before)).toMatchObject({ draws: "0", state: ["3", "-5", "9", "-2"] });
      await advance(owner.scope.timelineId, "random-live", boundary);
      await settle();
      const live = await state(owner.scope.timelineId);
      expect(live.lifecycle!.draws).toBe(1n);
      expect(live.lifecycle!.state).toEqual([66453493n, -83558395n, 160n, 320n]);
      const after = await forkFixtureWorld(owner, "after-random-event");
      expect(lifecycle(after)).toEqual({
        ...lifecycle(before),
        draws: "1",
        state: ["66453493", "-83558395", "160", "320"],
      });
      expect(lifecycle(before).draws).toBe("0");
      await advance(before.branchTimelineId, "random-preview", boundary);
      expect(await state(before.branchTimelineId)).toEqual(live);
      expect(await state(owner.scope.timelineId)).toEqual(live);
      const conception = async (timelineId: string) => {
        const events: unknown[] = JSON.parse(
          await owner.sql(`SELECT json_agg(payload->'kernelEvent' ORDER BY partition_sequence)
          FROM clockgrove.events WHERE timeline_id='${timelineId}' AND event_type='lifecycle.conceived'`),
        );
        // Commands and timelines have distinct attribution; compare the declared physical result.
        return events.map((row) => {
          const event = decodeCanonicalNode(row) as {
            type: string;
            payload: unknown;
            randomDraws: unknown;
          };
          return { type: event.type, payload: event.payload, randomDraws: event.randomDraws };
        });
      };
      const previewEvents = await conception(before.branchTimelineId);
      expect(previewEvents).toEqual(await conception(owner.scope.timelineId));
      expect(previewEvents).toMatchObject([
        {
          type: "lifecycle.conceived",
          payload: { objectId: "fixture.companion", coParentId: "fixture.keeper" },
        },
      ]);
    },
    { modelRoutes: false },
  );
}, 30_000);
