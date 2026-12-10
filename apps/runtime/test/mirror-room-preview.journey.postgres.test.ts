import {
  decodeConversationSession,
  decodeOpaqueId,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";

const file = "apps/runtime/test/mirror-room-preview.journey.postgres.test.ts";
it("scratches the mirror room clue on a preview while preserving the live room", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "mirror-room", {
      testNamePattern: "scratches the mirror room clue on a preview while preserving the live room",
    });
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

it("proves mirror room clock goldens, surviving native testimony and interpreted conversation", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "mirror-room", {
      testNamePattern:
        "proves mirror room clock goldens, surviving native testimony and interpreted conversation",
    });
  await withNativeParityOwner(
    async (owner) => {
      for (const scenario of ["mirror-room-traces", "mirror-room-surviving-testimony"]) {
        const runs = await nativeScenarioParity(owner, scenario, { rules: true });
        expect(runs.map((run) => run.run)).toEqual(["main"]);
        expect(reportNativeParity(runs)).toEqual([]);
        await owner.sql(`UPDATE clockgrove.world_memberships SET
        grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
        WHERE principal_id='principal-runtime'`);
        const post = (path: string, fields: object) =>
          owner.request(`/v1/runtime/${path}`, { version: 1, ...owner.scope, ...fields });
        const ask = async (actorId: string, mode: string) => {
          const opened = await post("conversations/create", { actorId });
          expect(opened.status, JSON.stringify(opened.body)).toBe(200);
          const session = decodeConversationSession(opened.body);
          expect(session.voiceMode).toBe(mode);
          if (mode === "interpreted")
            expect(session.disclosure).toBe(
              "Narrated interpretation of modeled state; the object is not sentient",
            );
          const spoken = await post("talk", {
            sessionId: session.sessionId,
            messageId: `${scenario}-${actorId}`,
            text: mode === "interpreted" ? "Describe the room." : "What happened to the clue?",
          });
          expect(spoken.status, JSON.stringify(spoken.body)).toBe(200);
          const receipt = decodeTalkReceipt(spoken.body);
          expect(receipt.reply.voiceMode).toBe(mode);
          return receipt.reply.text;
        };
        expect(await ask("mirror-room.mirror", "cognitive")).toBe(
          "I remember: episode resource.consumed mirror-room.mirror mirror-room.clue-seal in mirror-room.chamber. I am withholding something I remember.",
        );
        expect(await ask("mirror-room.witness", "cognitive")).toBe("I don't know.");
        expect(await ask("mirror-room.room", "interpreted")).toBe(
          "Scripted fixture reply: you have said 1 thing to me in this conversation.",
        );
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.conversation_messages m JOIN clockgrove.conversation_sessions s USING (tenant_id,session_id) WHERE s.actor_id='mirror-room.room' AND m.role='actor' AND m.voice_mode='interpreted'`,
          ),
        ).toBe("1");
      }
    },
    { ruleExecution: "on" },
  );
}, 120_000);
