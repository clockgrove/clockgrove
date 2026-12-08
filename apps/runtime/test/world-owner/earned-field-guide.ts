import { expect } from "vitest";
import { guideExperiences } from "./guide-experiences.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { nativeWorldCommands } from "./native-world-commands.js";
import { writeFieldGuideEdition } from "./write-field-guide-edition.js";

export async function earnElderGuideEditions(owner: NativeWorldOwner, secondAdvice?: string) {
  const actorId = "fixture.companion";
  const { state, command, move, advance } = nativeWorldCommands(owner);
  expect((await state()).lifecycle?.entries).toContainEqual(
    expect.objectContaining({ objectId: actorId, bornAt: 0n, stageIndex: 3 }),
  );
  let sequence = 0;
  const nextId = () => `guide-command-${++sequence}`;
  const moveToShelter = (y: bigint) => move(nextId(), actorId, [9000n, y]);
  await moveToShelter(18000n);
  await command(nextId(), "world.weather.set", { schemaVersion: 2, rainIntensity: 9000 });
  const editions: string[] = [];
  for (const [index, destination] of [
    [1, "fixture.den"],
    [2, "fixture.porch"],
  ] as const) {
    if (index === 2) {
      await command(nextId(), "object.retire", {
        schemaVersion: 1,
        objectId: "fixture.den",
        disposition: "discard",
      });
      await moveToShelter(10000n);
    }
    await advance(
      `guide-advance-${index}`,
      112n * 86_400_000n + (index === 1 ? 120_000n : 600_000n),
      BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states")),
    );
    const [visit] = await guideExperiences(owner, actorId, destination, "shelters");
    expect(visit?.belief.provenance).toMatchObject({
      ownerActorId: actorId,
      acquisition: "direct-perception",
    });
    expect(visit?.episode).toMatchObject({
      sourceEventType: "movement.completed",
      participants: expect.arrayContaining([actorId]),
    });
    const advice =
      index === 2 && secondAdvice !== undefined ? secondAdvice : `Shelter in ${destination}.`;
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
          text: advice,
          cites: [visit!.episodeId, visit!.beliefId],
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
      `${advice} [event:${visit!.episodeId}] [event:${visit!.beliefId}] Confidence: 7500/10000; limits: While this shelter remains available in rain`,
    );
    const projected = JSON.parse(
      await owner.sql(`SELECT clockgrove.recipient_guide_edition(actor_id,document_id,version,summary_evidence)
        FROM clockgrove.actor_document_versions WHERE version=${index}`),
    );
    expect(projected).toEqual({
      documentId: expect.any(String),
      authorActorId: actorId,
      version: index,
      title: proposal.guide.title,
      changes: proposal.guide.changes,
      sentences: [
        {
          text: advice,
          confidence: 7500,
          limits: "While this shelter remains available in rain",
          citationOrdinals: [1, 2],
        },
      ],
    });
    editions.push(content);
  }
  expect(editions[1]).toContain("Changed: Use the porch instead of the den");
  expect(
    await owner.sql("SELECT content FROM clockgrove.actor_document_versions WHERE version=1"),
  ).toBe(editions[0]);

  return { author: actorId, editions };
}
