import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeBeliefRevised, decodeEpisodeRecorded } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { openGuideTalk } from "./world-owner/guide-talk.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";
import { recordWave6Observation } from "./world-owner/wave6-evidence.js";
import { writeFieldGuideEdition } from "./world-owner/write-field-guide-edition.js";

const file = "apps/runtime/test/field-guide-recipient-edition.journey.postgres.test.ts";
const author = "fixture.companion";
const dish = "fixture.snack-dish";

async function foodExperiences(owner: NativeWorldOwner, actor: string) {
  return owner.withSqlClient(async (client) => {
    const result = await client.query(
      `SELECT b.event_id,b.payload,e.event_id AS episode_event,e.payload AS episode
       FROM clockgrove.cognitive_events b JOIN clockgrove.cognitive_events e USING (tenant_id,world_id,timeline_id,actor_id)
       WHERE b.actor_id=$1 AND b.event_type='BeliefRevised' AND b.payload->'proposition'->>'subject'=$2
       AND b.payload->'proposition'->>'relation'='relieves-hunger' AND e.event_type='EpisodeRecorded'
       AND e.payload->>'episodeId'=b.payload->>'episodeId' ORDER BY b.actor_sequence`,
      [actor, dish],
    );
    const rows = result.rows as readonly {
      event_id: string;
      payload: unknown;
      episode_event: string;
      episode: unknown;
    }[];
    return rows.map((row) => ({
      beliefId: row.event_id,
      belief: decodeBeliefRevised(row.payload),
      episodeId: row.episode_event,
      episode: decodeEpisodeRecorded(row.episode),
    }));
  });
}

function worldCommands(owner: NativeWorldOwner) {
  const state = async () =>
    (
      decodeCanonicalNode(
        JSON.parse(await owner.sql("SELECT document FROM clockgrove.partition_states")),
      ) as { state: WorldState }
    ).state;
  async function command(id: string, type: string, payload: object, target = 0n) {
    const submit = async () => {
      const revision =
        type === "world.advance"
          ? null
          : BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
      const envelope = advanceCommand(owner.world, id, target, revision);
      return owner.submit(type === "world.advance" ? envelope : { ...envelope, type, payload });
    };
    let result = await submit();
    // A pending rule may commit between reading the revision and submitting this same command.
    for (let retry = 0; result.status === 409 && retry < 4; retry++) {
      expect(result.body).toEqual({ error: "world_command_conflict", kind: "partition" });
      result = await submit();
    }
    expect(result, JSON.stringify(result)).toMatchObject({ status: 200 });
    expect(
      (await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null))
        .status,
    ).toBe(200);
  }
  const move = (id: string, actor: string, coordinates: readonly bigint[]) =>
    command(id, "movement.start", {
      schemaVersion: 1,
      objectId: actor,
      destination: { kind: "pose", pose: { frameId: "frame-grove", frameVersion: 1, coordinates } },
      unitsPerSecond: 1000n,
    });
  return {
    state,
    command,
    move,
    advance: (id: string, to: bigint) => command(id, "world.advance", {}, to),
  };
}

const editions = (owner: NativeWorldOwner, actor: string) =>
  owner.withSqlClient(
    async (client) =>
      (
        await client.query(
          `SELECT v.document_id,v.version,v.source_hash,v.content FROM clockgrove.actor_document_versions v
    JOIN clockgrove.actor_documents d USING(tenant_id,document_id) WHERE d.kind='field-guide' AND v.actor_id=$1 ORDER BY v.version`,
          [actor],
        )
      ).rows as {
        document_id: string;
        version: number;
        source_hash: string;
        content: string;
      }[],
  );

it.skipIf(isNativeWorldOwnerChild())(
  "a recipient verifies a shared edition firsthand",
  () => runNativeWorldOwnerProcess(file, elderKitPack),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "the kit authors its own correction from the reading and the empty visit",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const { state, command, move, advance } = worldCommands(owner);
        const start = await state();
        const target = start.entities.find((e) => e.objectId === dish)!;
        await move("elder-visits-dish", author, target.pose.coordinates);
        await advance("elder-arrives", start.simulationTime + 60000n);
        await command("fill-dish", "resource.transfer", {
          schemaVersion: 1,
          fromObjectId: "fixture.household-food",
          toObjectId: dish,
          kind: "food",
          quantity: 3,
        });
        await command("elder-meal", "resource.consume", {
          schemaVersion: 1,
          consumerId: author,
          objectId: dish,
          kind: "food",
          quantity: 1,
        });
        const [meal] = await foodExperiences(owner, author);
        expect(meal?.belief).toMatchObject({
          evidence: "supports",
          provenance: { acquisition: "direct-perception", ownerActorId: author },
        });
        await writeFieldGuideEdition(
          owner,
          author,
          {
            guide: {
              title: "Finding food at the snack dish",
              audience: { kind: "actor", actorId: author },
              changes: { what: "First edition", why: "I ate at the dish" },
            },
            sentences: [
              {
                text: "Food in fixture.snack-dish.",
                cites: [meal!.episodeId, meal!.beliefId],
                confidence: 7500,
                limits: "While the dish still holds food",
              },
            ],
          },
          1,
        );
        const original = await editions(owner, author);
        expect(original).toHaveLength(1);
        const edition = { documentId: original[0]!.document_id, version: 1 };
        const { open, use, recipient, kit, member } = await openGuideTalk(owner);
        const elderSession = await open(author, member),
          reader = await open(kit, recipient);
        // The first standing configuration binds this actor to its authoring principal.
        const subscription = await use(elderSession, "bind-elder", "subscription.create", {
          eventType: "ClockPolicyChanged",
          input: "Notice a clock policy change.",
        });
        expect(subscription, JSON.stringify(subscription)).toMatchObject({ status: "succeeded" });
        const share = await use(elderSession, "share-food", "guide.share", {
          ...edition,
          audienceActorIds: [kit],
          recipientActorIds: [kit],
        });
        expect(share, JSON.stringify(share)).toMatchObject({ status: "succeeded" });
        const read = await use(reader, "read-food", "guide.read", edition);
        expect(read, JSON.stringify(read)).toMatchObject({
          status: "succeeded",
          result: { ...edition, authorActorId: author },
        });
        // Outside the pack’s five-metre perception range, the guide is the kit’s only food evidence.
        await move("kit-outside-sight", kit, [23000n, 13000n]);
        await advance("kit-at-start", (await state()).simulationTime + 15000n);
        const [reading] = await foodExperiences(owner, kit);
        expect(reading?.belief).toMatchObject({
          provenance: { acquisition: "testimony", epistemic: "hearsay", ownerActorId: kit },
        });
        expect(reading?.episode).toMatchObject({ sourceEventType: "guide.read" });
        const grant = await owner.withSqlClient(
          async (client) =>
            (
              await client.query(
                `SELECT event_id FROM clockgrove.cognitive_events
      WHERE event_type='FieldGuideShared' AND actor_id=$1 AND payload->>'documentId'=$2 AND (payload->>'version')::int=$3`,
                [author, edition.documentId, edition.version],
              )
            ).rows,
        );
        expect(grant).toEqual([{ event_id: reading!.episode.guide?.grantEventId }]);
        expect(reading!.episode.guide).toEqual({
          ...edition,
          grantEventId: expect.any(String),
        });
        expect(reading!.episode.provenance.sources).toContainEqual({
          kind: "event",
          id: reading!.episode.guide!.grantEventId,
          revision: expect.any(Number),
        });
        const due = BigInt(
          await owner.sql(
            `SELECT min(due_at) FROM clockgrove.partition_schedules WHERE kind='world.decision' AND tie_break_key='${kit}' AND status='pending'`,
          ),
        );
        await advance("kit-chooses-dish", due);
        const choosing = await state();
        expect(choosing.entities.find((e) => e.objectId === kit)?.selectedAction).toMatchObject({
          kind: "seek-food",
          targetObjectId: dish,
        });
        const decisionInputs = decodeCanonicalNode(
          JSON.parse(
            await owner.sql(
              `SELECT document FROM clockgrove.decision_cognition_reads WHERE object_id='${kit}' AND command_id='kit-chooses-dish' ORDER BY draft_index DESC LIMIT 1`,
            ),
          ),
        ) as { reads: { ref: string }[] };
        expect(decisionInputs.reads.map((item) => item.ref)).toContain(
          `learned:${reading!.belief.beliefId}@${reading!.belief.revision}`,
        );
        const remaining = choosing.entities.find((e) => e.objectId === dish)!.resource!.quantity;
        expect(remaining).toBeGreaterThan(0);
        await advance("settle-household", due);
        await command("empty-dish", "resource.consume", {
          schemaVersion: 1,
          objectId: dish,
          kind: "food",
          quantity: remaining,
        });
        expect((await state()).entities.find((e) => e.objectId === dish)?.resource?.quantity).toBe(
          0,
        );
        await advance("kit-actually-arrives", due + 120000n);
        const experiences = await foodExperiences(owner, kit);
        expect(experiences).toHaveLength(2);
        const visit = experiences[1]!;
        expect(visit.belief).toMatchObject({
          previousRevisionId: reading!.beliefId,
          beliefId: reading!.belief.beliefId,
          evidence: "contradicts",
          provenance: { acquisition: "direct-perception", ownerActorId: kit },
        });
        expect(visit.belief.confidence).toBeLessThan(reading!.belief.confidence);
        expect(visit.episode).toMatchObject({
          sourceEventType: "movement.completed",
          participants: expect.arrayContaining([kit, dish]),
        });
        const correction = `I found the snack dish empty after reading Gracie’s recommendation in edition ${edition.version}.`;
        await writeFieldGuideEdition(
          owner,
          kit,
          {
            guide: {
              title: "Checking the snack dish",
              audience: { kind: "actor", actorId: kit },
              changes: {
                what: "Check the dish before relying on it",
                why: "I found the dish empty",
              },
            },
            sentences: [
              {
                text: correction,
                cites: [reading!.episodeId, visit.episodeId],
                confidence: 7500,
                limits: "This was one visit",
              },
            ],
          },
          1,
        );
        const own = await editions(owner, kit);
        expect(own).toHaveLength(1);
        expect(own[0]!.document_id).not.toBe(edition.documentId);
        expect(own[0]!.content).toContain(
          `${correction} [event:${reading!.episodeId}] [event:${visit.episodeId}]`,
        );
        expect(own[0]!.content).not.toContain(meal!.episodeId);
        expect(await editions(owner, author)).toEqual(original);
        const citedEvents = Array.from(
          own[0]!.content.matchAll(/\[event:([^\]]+)\]/g),
          (match) => match[1],
        );
        const newEditionSourceEventId = citedEvents.find((id) => id === visit.episodeId);
        expect(newEditionSourceEventId).toBe(visit.episodeId);
        await recordWave6Observation("guideEdition", {
          file,
          fullName: "the kit authors its own correction from the reading and the empty visit",
          evidence: {
            author: meal!.belief.provenance.ownerActorId,
            recipient: visit.belief.provenance.ownerActorId,
            originalVersion: reading!.episode.guide!.version,
            editionDocumentId: reading!.episode.guide!.documentId,
            grantEventId: grant[0]!.event_id,
            citedGrantEventId: reading!.episode.guide!.grantEventId,
            recipientEditionDocumentId: own[0]!.document_id,
            testimonyEventId: reading!.episodeId,
            firsthandEventId: visit.episodeId,
            newEditionSourceEventId,
          },
        });
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
