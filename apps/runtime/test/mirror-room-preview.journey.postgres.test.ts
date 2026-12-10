import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/mirror-room-preview.journey.postgres.test.ts";
it("scratches the mirror room clue on a preview while preserving the live room", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "mirror-room");
  await withNativeWorldOwner(async (owner) => {
    await enablePreviewInspection(owner);
    const live = await owner.sql(`SELECT state_hash FROM clockgrove.partition_states
      WHERE timeline_id='${owner.scope.timelineId}'`);
    const fork = await forkFixtureWorld(owner, "mirror-room-preview");
    expect(fork.manifest.pack).toMatchObject({
      packId: "clockgrove.mirror-room",
      packVersion: "1.0.0",
    });
    const timelineId = decodeOpaqueId(fork.branchTimelineId, "TimelineId");
    const command = advanceCommand(
      owner.world,
      "preview-scratch",
      0n,
      BigInt(fork.manifest.partitionHeads[0]!.stateRevision),
    );
    const result = await owner.submit(
      {
        ...command,
        target: { ...command.target, timelineId },
        type: "surface.interact",
        attribution: { ...command.attribution, effectiveActorId: "mirror-room.mirror" },
        payload: {
          schemaVersion: 1,
          actorId: "mirror-room.mirror",
          zoneId: "clue-face",
          interactionId: "scratch",
          intensity: 6000,
          point: { u: 3000, v: 5000 },
        },
      },
      { timelineId },
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(
      JSON.parse(
        await owner.sql(`SELECT jsonb_agg(jsonb_build_object(
      'timeline',timeline_id,'type',event_type)) FROM clockgrove.events
      WHERE command_id='preview-scratch'`),
      ),
    ).toEqual([{ timeline: timelineId, type: "surface.interacted" }]);
    expect(
      await owner.sql(`SELECT state_hash FROM clockgrove.partition_states
      WHERE timeline_id='${owner.scope.timelineId}'`),
    ).toBe(live);
    expect(
      await owner.sql(`SELECT count(*) FROM clockgrove.events
      WHERE timeline_id='${owner.scope.timelineId}' AND event_type='surface.interacted'`),
    ).toBe("0");
  });
}, 30_000);
