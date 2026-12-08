import { decodeCanonicalNode } from "@clockgrove/application";
import { expect } from "vitest";
import { advanceCommand } from "../world-fixture.js";
import { openGuideTalk } from "./guide-talk.js";
import { guideWorldCommands } from "./guide-world-commands.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { writeFieldGuideEdition } from "./write-field-guide-edition.js";

export async function openSharedRainGuide(owner: NativeWorldOwner, lastEdition: 1 | 3) {
  const actorId = "fixture.companion";
  const state = decodeCanonicalNode(
    JSON.parse(await owner.sql("SELECT document::text FROM clockgrove.partition_states")),
  ) as { state: { lifecycle: { entries: unknown[] } } };
  expect(state.state.lifecycle.entries).toContainEqual(
    expect.objectContaining({ objectId: actorId, bornAt: 0n, stageIndex: 3 }),
  );
  const { perceive, command: submit, move } = guideWorldCommands(owner);
  let sequence = 0;
  const command = (type: string, payload: object) =>
    submit(`guide-command-${++sequence}`, type, payload);
  const moveToShelter = (y: bigint) => move(`guide-command-${++sequence}`, actorId, [9000n, y]);
  await moveToShelter(18000n);
  await command("world.weather.set", { schemaVersion: 2, rainIntensity: 9000 });
  const editions: string[] = [];
  for (const [index, destination] of [
    [1, "fixture.den"],
    [2, "fixture.porch"],
    [3, "fixture.porch"],
  ] as const) {
    if (index > lastEdition) break;
    if (index === 2) {
      await command("object.retire", {
        schemaVersion: 1,
        objectId: "fixture.den",
        disposition: "discard",
      });
      await moveToShelter(10000n);
    }
    if (index === 3) await moveToShelter(10001n);
    expect(
      (
        await owner.submit(
          advanceCommand(
            owner.world,
            `guide-advance-${index}`,
            112n * 86_400_000n + (index === 1 ? 120_000n : BigInt(index) * 300_000n),
            BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states")),
          ),
        )
      ).status,
    ).toBe(200);
    await perceive();
    const evidence = JSON.parse(
      await owner.sql(
        `SELECT json_agg(json_build_object('id',event_id,'payload',payload) ORDER BY actor_sequence DESC) FROM clockgrove.cognitive_events WHERE actor_id='${actorId}' AND (event_type='EpisodeRecorded' AND payload->>'sourceEventType'='movement.completed' OR event_type='BeliefRevised' AND payload->'proposition'->>'relation'='shelters' AND payload->'proposition'->>'subject'='${destination}')`,
      ),
    ) as { id: string; payload: Record<string, unknown> }[];
    const belief = evidence.find(
      (item) =>
        (item.payload.proposition as { subject?: string } | undefined)?.subject === destination,
    )!;
    if (index !== 3)
      expect(belief.payload.provenance).toMatchObject({
        ownerActorId: actorId,
        acquisition: "direct-perception",
      });
    const episode = evidence.find(
      (item) =>
        item.payload.episodeId === belief.payload.episodeId &&
        item.payload.sourceEventType === "movement.completed",
    )!;
    expect(episode.payload.participants).toContain(actorId);
    const proposal = {
      guide: {
        title: "Where to shelter in rain",
        audience: { kind: "actor" as const, actorId },
        changes: {
          what: index === 1 ? "First edition" : "Use the porch instead of the den",
          why:
            index === 1 ? "Observed dry shelter" : "The den was retired; the porch now shelters me",
        },
      },
      sentences: [
        {
          text: index === 3 ? `Do not shelter in ${destination}.` : `Shelter in ${destination}.`,
          cites: [episode.id, belief.id],
          confidence: 7500,
          limits: "While this shelter remains available in rain",
        },
      ],
    };
    await writeFieldGuideEdition(owner, actorId, proposal, index);
    const content = await owner.sql(
      `SELECT content FROM clockgrove.actor_document_versions WHERE version=${index}`,
    );
    expect(content).toContain(
      `${index === 3 ? "Do not shelter" : "Shelter"} in ${destination}. [event:${episode.id}] [event:${belief.id}] Confidence: 7500/10000; limits: While this shelter remains available in rain`,
    );
    editions.push(content);
  }
  const { open, talk, use: useTool, member, recipient } = openGuideTalk(owner);
  const elderSession = await open(actorId, member);
  const kitSession = await open("fixture.keeper", recipient);
  let turn = 0;
  const use = (session: string, capability: string, input: object) =>
    useTool(session, `guide-tool-${++turn}`, capability, input);
  expect(
    await use(elderSession, "subscription.create", {
      eventType: "ClockPolicyChanged",
      input: "Notice a clock policy change.",
    }),
  ).toMatchObject({ status: "succeeded" });
  const documentId = await owner.sql(
    "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
  );
  const shareInput = {
    documentId,
    version: 1,
    audienceActorIds: ["fixture.keeper"],
    recipientActorIds: ["fixture.keeper"],
  };
  expect(
    await use(elderSession, "guide.share", {
      ...shareInput,
      recipientActorIds: ["fixture.dependent"],
    }),
  ).toMatchObject({ status: "failed", code: "invalid_input" });
  const shared = await use(elderSession, "guide.share", shareInput);
  expect(shared.status, JSON.stringify(shared)).toBe("succeeded");
  return {
    actorId,
    command,
    documentId,
    editions,
    elderSession,
    kitSession,
    recipient,
    shareInput,
    shared,
    talk,
    use,
  };
}
