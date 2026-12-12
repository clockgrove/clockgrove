import { decodeCanonicalNode } from "@clockgrove/application";
import {
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
} from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect } from "vitest";
import { advanceCommand } from "../world-fixture.js";
import { nextKitDecision, physicalHistory, readKitChoice } from "./elder-decision.js";
import { shareFoodGuide, writeFoodGuide } from "./field-guide-writer.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { NativeDriver } from "./native-parity.js";

const elder = "fixture.companion";
const kit = "fixture.keeper";
const porch = "fixture.porch";
const holder = "fixture.trash-can";

/** Read the physical event and the owner's perception, episode and belief in this world and timeline. */
async function revision(owner: NativeWorldOwner, actor: string, subject: string, number: number) {
  const { tenantId, worldId, timelineId } = owner.scope;
  const rows = await owner.withSqlClient(
    async (client) =>
      (
        await client.query(
          `SELECT b.event_id AS belief_event, b.payload AS belief, ep.payload AS episode,
            p.payload AS perception, e.event_id AS source, e.event_type AS type,
            e.command_id AS command, e.journal_position::text AS position, e.payload->'kernelEvent' AS physical
       FROM clockgrove.cognitive_events b
       JOIN clockgrove.cognitive_events ep USING (tenant_id,world_id,timeline_id,actor_id)
       JOIN clockgrove.cognitive_events p USING (tenant_id,world_id,timeline_id,actor_id)
       JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id)=(b.tenant_id,b.world_id,b.timeline_id)
        AND e.event_id=ep.payload->>'sourceEventId'
      WHERE b.tenant_id=$1 AND b.world_id=$2 AND b.timeline_id=$3 AND b.actor_id=$4 AND b.event_type='BeliefRevised'
        AND b.payload->'proposition'->>'subject'=$5 AND b.payload->>'revision'=$6
        AND ep.event_type='EpisodeRecorded' AND ep.event_id=b.payload->>'episodeId'
        AND p.event_type='PerceptionRecorded' AND p.event_id=ep.payload->'perceptionIds'->>0`,
          [tenantId, worldId, timelineId, actor, subject, String(number)],
        )
      ).rows,
  );
  expect(rows).toHaveLength(1);
  const row = rows[0] as {
    belief_event: string;
    belief: unknown;
    episode: unknown;
    perception: unknown;
    source: string;
    type: string;
    command: string;
    position: string;
    physical: unknown;
  };
  const belief = decodeBeliefRevised(row.belief);
  const episode = decodeEpisodeRecorded(row.episode);
  const perception = decodePerceptionRecorded(row.perception);
  expect(episode.perceptionIds).toEqual([perception.perceptionId]);
  expect(
    [belief.provenance, episode.provenance, perception.provenance].map((p) => p.ownerActorId),
  ).toEqual([actor, actor, actor]);
  expect(belief.provenance.sources).toEqual(episode.provenance.sources);
  expect(episode.provenance.sources).toEqual(
    expect.arrayContaining([
      { kind: "perception", id: perception.perceptionId, revision: perception.sourceRevision },
      { kind: "event", id: row.source, revision: perception.sourceRevision },
    ]),
  );
  expect(perception).toMatchObject({
    sourceEventId: row.source,
    sourceEventType: row.type,
    detailLevel: "full",
  });
  expect(belief.proposition).toEqual({
    subject,
    relation: subject === porch ? "shelters" : "relieves-hunger",
    object: actor,
  });
  const physical = decodeCanonicalNode(row.physical) as {
    attribution: { effectiveActorId: string };
    payload: Record<string, unknown>;
  };
  if (row.type === "movement.completed") expect(physical.payload.objectId).toBe(actor);
  if (row.type === "resource.consumed")
    expect(physical.payload).toMatchObject({
      consumerId: actor,
      objectId: subject,
      kind: "food",
      quantity: 1,
    });
  return {
    actor,
    proposition: belief.proposition,
    beliefId: belief.beliefId,
    beliefEventId: row.belief_event,
    revision: belief.revision,
    previousRevisionId: belief.previousRevisionId,
    confidence: belief.confidence,
    evidence: belief.evidence,
    acquisition: belief.provenance.acquisition,
    epistemic: belief.provenance.epistemic,
    episodeId: episode.episodeId,
    perceptionId: perception.perceptionId,
    sourceEventId: row.source,
    sourceEventType: row.type,
    sourceCommandId: row.command,
    sourcePosition: row.position,
    ...(row.type === "social.taught"
      ? {
          teaching: {
            teacherId: physical.attribution.effectiveActorId,
            recipientId: physical.payload.recipientId,
            subject: physical.payload.subjectId,
            relation: physical.payload.relation,
            evidence: physical.payload.evidence,
          },
        }
      : {}),
  };
}

/** The journal-backed physical state at the elder's meal. The holder is inside real protective cover. */
async function mealContext(owner: NativeWorldOwner) {
  const { state } = decodeCanonicalNode(
    JSON.parse(await owner.sql("SELECT document::text FROM clockgrove.partition_states")),
  ) as { state: WorldState };
  const entities = [elder, kit, holder, porch].map((id) =>
    state.entities.find((e) => e.objectId === id),
  );
  expect(entities.map((e) => e?.pose.coordinates)).toEqual(Array(4).fill([8000n, 8000n]));
  expect(state.weather.rainIntensity).toBe(9000);
  const cohort = [elder, kit].map((actor) => {
    const member = state.lifecycle?.entries.find((entry) => entry.objectId === actor);
    return { actor, stage: member?.stageIndex, bornAt: member?.bornAt.toString() };
  });
  expect(cohort).toEqual([
    { actor: elder, stage: 3, bornAt: "0" },
    { actor: kit, stage: 0, bornAt: String(92n * 86_400_000n) },
  ]);
  const protection = entities[3]?.shelter?.rainProtection;
  expect(protection).toBe(5000);
  return {
    simulationTime: state.simulationTime.toString(),
    rainIntensity: state.weather.rainIntensity,
    cohort,
    porchRainProtection: protection,
    coordinates: entities[3]!.pose.coordinates.map(String),
    occupants: entities.map((e) => e!.objectId),
  };
}

export async function elderSourceLesson(
  owner: NativeWorldOwner,
  taught: boolean,
  exposeCedar = false,
  hooks: {
    shareGuide?: boolean;
    storm?: () => Promise<unknown>;
    settleMovementOnAdvance?: boolean;
    beforeChoice?: (source: Awaited<ReturnType<typeof revision>>) => Promise<unknown>;
  } = {},
) {
  const driver = new NativeDriver(owner, Promise.resolve(), true);
  const command = (key: string, type: string, payload: Record<string, unknown>) => ({
    ...advanceCommand(owner.world, `source-lesson-${key}`, 0n, null),
    type,
    payload: { schemaVersion: 1, ...payload },
  });
  async function submit(key: string, type: string, payload: Record<string, unknown>) {
    const current = BigInt(
      await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
    );
    const receipt = await owner.submit({
      ...command(key, type, payload),
      expected: { partitionRevision: current },
    });
    expect(receipt.status, key).toBe(200);
    // Movement starts only schedule arrival. A following advance settles the actual perceptions.
    if (!(hooks.settleMovementOnAdvance && type === "movement.start")) await driver.settle();
  }
  const move = (key: string, objectId: string, x: bigint) =>
    submit(key, "movement.start", {
      objectId,
      destination: {
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [x, 8000n] },
      },
      unitsPerSecond: 1000n,
    });
  async function advance(key: string, span: bigint) {
    const time = BigInt(
      await owner.sql("SELECT simulation_time::text FROM clockgrove.partition_states"),
    );
    const receipt = await owner.submit(
      advanceCommand(owner.world, `source-lesson-${key}`, time + span, null),
    );
    expect(receipt.status, key).toBe(200);
    await driver.settle();
  }
  const stock = (key: string, quantity: number) =>
    submit(key, "resource.transfer", {
      fromObjectId: "fixture.household-food",
      toObjectId: holder,
      kind: "food",
      quantity,
    });
  const eat = (key: string, consumerId: string, quantity: number) =>
    submit(key, "resource.consume", { consumerId, objectId: holder, kind: "food", quantity });
  async function teach(
    key: string,
    source: Awaited<ReturnType<typeof revision>>,
    topic: string,
    learningGoal: string,
  ) {
    const { subject, relation } = source.proposition;
    const proposal = command(key, "social.teach", {
      recipientId: kit,
      subjectId: subject,
      relation,
      topic,
      learningGoal,
      evidence: [source.sourceEventId],
    });
    const result = await driver.actorCommand({
      ...proposal,
      attribution: { ...proposal.attribution, effectiveActorId: elder },
    });
    expect(result.status, key).toBe(200);
    await driver.settle();
    const heard = await revision(owner, kit, subject, 1);
    expect(heard).toMatchObject({
      acquisition: "testimony",
      evidence: "supports",
      sourceEventType: "social.taught",
      previousRevisionId: null,
      teaching: {
        teacherId: elder,
        recipientId: kit,
        subject,
        relation,
        evidence: [source.sourceEventId],
      },
    });
    expect(heard.sourceCommandId).toBe((result.body as { commandId: string }).commandId);
    expect(heard.confidence).toBeGreaterThan(0);
    expect(heard.confidence).toBeLessThan(source.confidence);
    expect(BigInt(heard.sourcePosition)).toBeGreaterThan(BigInt(source.sourcePosition));
    return heard;
  }

  await move("move-holder", holder, 8000n);
  await move("move-elder", elder, 8000n);
  await move("move-kit", kit, 8000n);
  await advance("arrive", 30_000n);
  const captured = hooks.storm
    ? await hooks.storm()
    : await submit("storm", "world.weather.set", { schemaVersion: 2, rainIntensity: 9000 });
  await move("elder-leaves-cover", elder, 9500n);
  await advance("elder-returns-in-rain", 150_000n);
  const elderCover = await revision(owner, elder, porch, 1);
  expect(elderCover).toMatchObject({
    sourceEventType: "movement.completed",
    sourceCommandId: "source-lesson-elder-returns-in-rain",
    acquisition: "direct-perception",
    evidence: "supports",
    confidence: 7500,
    previousRevisionId: null,
  });
  const nextWake = await nextKitDecision(owner);
  const taughtCover = taught
    ? await teach("teach-shelter", elderCover, "Porch shelter", "Find cover during rain")
    : undefined;

  await stock("stock", 2);
  await eat("elder-food", elder, 1);
  const context = await mealContext(owner);
  const elderFood = await revision(owner, elder, holder, 1);
  expect(elderFood).toMatchObject({
    sourceEventType: "resource.consumed",
    sourceCommandId: "source-lesson-elder-food",
    acquisition: "direct-perception",
    evidence: "supports",
    confidence: 7500,
    previousRevisionId: null,
  });
  const taughtFood = taught
    ? await teach("teach-food", elderFood, "Food at the porch", "Find a meal during rain")
    : undefined;

  const original =
    taughtFood && hooks.shareGuide
      ? await writeFoodGuide(owner, elder, `Food in ${holder}.`, [
          elderFood.episodeId,
          elderFood.beliefEventId,
        ])
      : undefined;
  const shared = original && (await shareFoodGuide(owner, original.document_id));
  if (hooks.shareGuide) await advance("read-guide", 1n);
  // End access after one reading. The keeper retains testimony, not the private draft.
  if (shared) await shared.revoke();
  await eat("kit-final-food", kit, 1);
  await stock("restock", 1);
  await eat("elder-final-food", elder, 1);
  // Equal-confidence testimony forms a new episode without reinforcing the existing belief.
  const reading =
    shared &&
    JSON.parse(
      await owner.sql(
        `SELECT json_build_object('episodeId',event_id,'guide',payload->'guide','provenance',payload->'provenance','sequence',actor_sequence)::text
     FROM clockgrove.cognitive_events WHERE actor_id='${kit}' AND event_type='EpisodeRecorded'
     AND payload->>'sourceEventType'='guide.read' AND payload->>'sourceEventId'='${shared.eventId}'`,
      ),
    );
  if (shared)
    expect(reading).toMatchObject({
      provenance: { ownerActorId: kit, acquisition: "testimony", epistemic: "hearsay" },
      guide: { documentId: original.document_id, version: 1, grantEventId: shared.eventId },
    });
  // The elder's publishing consolidation revises the source belief before the second meal.
  const published =
    original &&
    JSON.parse(
      await owner.sql(
        `SELECT json_build_object('beliefEventId',event_id,'previous',payload->>'previousRevisionId','confidence',payload->'confidence','source',payload->'provenance'->'sources'->0->>'id')::text
     FROM clockgrove.cognitive_events WHERE actor_id='${elder}' AND event_type='BeliefRevised'
     AND payload->>'beliefId'='${elderFood.beliefId}' AND payload->>'revision'='2'`,
      ),
    );
  if (published)
    expect(published).toMatchObject({
      previous: elderFood.beliefEventId,
      source: original.summary_evidence.consolidationId,
    });
  const depleted = [];
  if (taughtFood)
    for (const [prior, key] of [
      [taughtFood, "kit-final-food"],
      [elderFood, "elder-final-food"],
    ] as const) {
      const publication = prior.actor === elder && published;
      const next = await revision(owner, prior.actor, holder, publication ? 3 : 2);
      expect(next).toMatchObject({
        beliefId: prior.beliefId,
        previousRevisionId: (publication || prior).beliefEventId,
        sourceEventType: "resource.consumed",
        sourceCommandId: `source-lesson-${key}`,
        acquisition: "direct-perception",
        evidence: "contradicts",
      });
      expect(next.confidence).toBeLessThan((publication || prior).confidence);
      expect(BigInt(next.sourcePosition)).toBeGreaterThan(BigInt(taughtFood.sourcePosition));
      depleted.push(next);
    }
  if (reading) {
    const visit = await owner.sql(
      `SELECT actor_sequence FROM clockgrove.cognitive_events WHERE event_id='${depleted[0]!.episodeId}'`,
    );
    expect(Number(visit)).toBeGreaterThan(reading.sequence);
  }
  await move("kit-leaves-cover", kit, 9500n);
  await advance("kit-returns-in-rain", 150_000n);
  // The authored visit precedes the same pending autonomous decision in the two histories.
  await move("kit-reenters-cover", kit, 8000n);
  await advance("kit-arrival-in-rain", 3000n);
  const revisited = await revision(owner, kit, porch, taught ? 2 : 1);
  if (taughtCover)
    expect(revisited).toMatchObject({
      beliefId: taughtCover.beliefId,
      previousRevisionId: taughtCover.beliefEventId,
      sourceEventType: "movement.completed",
      sourceCommandId: "source-lesson-kit-reenters-cover",
      acquisition: "direct-perception",
      evidence: "supports",
      confidence: 1225,
    });
  if (taughtCover)
    expect(BigInt(revisited.sourcePosition)).toBeGreaterThan(BigInt(taughtCover.sourcePosition));
  else
    expect(revisited).toMatchObject({
      previousRevisionId: null,
      confidence: 7500,
      acquisition: "direct-perception",
    });
  if (exposeCedar) await move("place-cedar-by-porch", "fixture.cedar-hollow", 9000n);
  const authored = await hooks.beforeChoice?.(revisited);
  const due = await nextKitDecision(owner);
  expect(due).toBe(nextWake);
  const wake = advanceCommand(owner.world, "source-lesson-next-kit-wake", due, null, {
    maxInputs: 1024,
    maxEvents: 4096,
  });
  const advanced = await owner.submit(wake);
  expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
  await driver.settle();
  const choice = await readKitChoice(
    owner,
    wake.commandId,
    due,
    taughtCover ? [revisited, taughtCover] : [revisited],
  );
  const history = await physicalHistory(owner);
  const exposure = exposeCedar
    ? await owner.withSqlClient(async (client) => {
        const result = await client.query(
          `SELECT event_id AS "eventId", event_type AS type, journal_position::text AS position, simulation_time::text AS time, payload->'kernelEvent' AS physical
       FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
       AND event_type IN ('movement.started','movement.completed')
       AND command_id IN ('source-lesson-place-cedar-by-porch','source-lesson-next-kit-wake') ORDER BY journal_position`,
          [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, owner.scope.spaceId],
        );
        return (
          result.rows as {
            eventId: string;
            type: string;
            position: string;
            time: string;
            physical: unknown;
          }[]
        ).flatMap(({ physical, ...row }) => {
          const event = decodeCanonicalNode(physical) as { payload: { objectId: string } };
          return event.payload.objectId === "fixture.cedar-hollow" ? [row] : [];
        });
      })
    : undefined;

  const physicalEvents = exposeCedar
    ? await owner.withSqlClient(
        async (client) =>
          (
            await client.query(
              `SELECT event_id AS "eventId",command_id AS "commandId",event_type AS type,
       journal_position::text AS position,simulation_time::text AS time
       FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
       AND command_id=ANY($5::text[]) ORDER BY journal_position`,
              [
                owner.scope.tenantId,
                owner.scope.worldId,
                owner.scope.timelineId,
                owner.scope.spaceId,
                history.commandIds,
              ],
            )
          ).rows as {
            eventId: string;
            commandId: string;
            type: string;
            position: string;
            time: string;
          }[],
      )
    : undefined;
  const lessons = Number(
    await owner.sql("SELECT count(*) FROM clockgrove.events WHERE event_type='social.taught'"),
  );
  expect(lessons).toBe(taught ? 2 : 0);
  return {
    scope: owner.scope,
    ...(captured ? { captured } : {}),
    ...(authored ? { authored } : {}),
    context,
    history,
    ...(exposure ? { exposure, physicalEvents } : {}),
    lessons,
    choice,
    shelter: { elderDirect: elderCover, kitTestimony: taughtCover, kitRevisit: revisited },
    guide: { original, reading },
    food: { elderDirect: elderFood, ...(taughtFood ? { kitTestimony: taughtFood, depleted } : {}) },
  };
}
