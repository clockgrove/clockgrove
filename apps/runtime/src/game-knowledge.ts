import {
  decodeCanonicalDocument,
  decodeVisitorTransition,
  gameEndingOf,
  plainValue,
  type RuntimeAuthorizationContext,
  VISITOR_COMMONS,
  VISITOR_SOUND,
  VISITOR_TRANSITION,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  decodeBeliefRevised,
  decodeOpaqueId,
  decodePerceptionRecorded,
} from "@clockgrove/contracts";
import { reduceWorldEvent, type WorldState } from "@clockgrove/domain";
import { comesIn, type gamesView, perceptionPolicyOf } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlWorldProvisioningStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { type Evidence, gameFacts } from "./game-facts.js";
import { type OpeningRecord, openingComparison } from "./opening-comparison.js";
import { sceneHistory } from "./scene-perception-history.js";
import type { SightedRead } from "./visitor-looks/family.js";
import { behaviorPolicy } from "./visitor-plot.js";

type Games = ReturnType<typeof gamesView>;
type Account = ReturnType<ReturnType<typeof gameFacts>["view"]>;

async function evidenceOf(
  client: PostgreSqlClient,
  visitor: WorldPartitionScope,
  authorization: RuntimeAuthorizationContext,
  through: bigint,
) {
  const evidence: Evidence = { witnesses: new Map(), revisions: new Map() };
  const { tenantId, worldId, timelineId } = visitor;
  const opening = await new PostgreSqlWorldProvisioningStore(client).readOpening({
    authorization,
    worldId,
    timelineId,
  });
  await withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const { rows } = await client.query(
      `WITH evidence AS (
       SELECT b.actor_id, b.actor_sequence,b.event_type,b.payload, e.payload->>'sourceEventId' AS source
       FROM clockgrove.cognitive_events b
       JOIN clockgrove.cognitive_events e ON e.tenant_id=b.tenant_id AND e.world_id=b.world_id
         AND e.timeline_id=b.timeline_id AND e.actor_id=b.actor_id AND e.event_id=b.payload->>'episodeId'
       WHERE b.tenant_id=$1 AND b.world_id=$2 AND b.timeline_id=$3
         AND b.event_type='BeliefRevised' AND e.event_type='EpisodeRecorded'
       UNION ALL
       SELECT actor_id,actor_sequence,event_type,payload,payload->>'sourceEventId'
       FROM clockgrove.cognitive_events
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_type='PerceptionRecorded'
         AND payload->>'detailLevel'<>'none' AND payload->>'sourceEventType'=ANY($6::text[])
       )
       SELECT actor_id,event_type,payload,source FROM evidence
       WHERE starts_with(source, 'opening:' || $2 || ':') OR EXISTS (
         SELECT FROM clockgrove.events e WHERE e.tenant_id=$1 AND e.world_id=$2
           AND e.timeline_id=$3 AND e.partition_id=$4 AND e.partition_sequence <= $5
           AND e.event_id=source AND e.event_type=ANY($6::text[]))
       ORDER BY actor_id,actor_sequence`,
      [
        tenantId,
        worldId,
        timelineId,
        visitor.partitionId,
        through.toString(),
        [...WORLD_KERNEL_EVENT_TYPES, VISITOR_SOUND],
      ],
    );
    for (const row of rows as {
      actor_id: string;
      event_type: string;
      payload: unknown;
      source: string;
    }[]) {
      if (row.event_type === "PerceptionRecorded") {
        const list = evidence.witnesses.get(row.source) ?? [];
        list.push({ actor: row.actor_id, sense: decodePerceptionRecorded(row.payload) });
        evidence.witnesses.set(row.source, list);
        continue;
      }
      const list = evidence.revisions.get(row.source) ?? [];
      list.push({ actor: row.actor_id, belief: decodeBeliefRevised(row.payload) });
      evidence.revisions.set(row.source, list);
    }
  });
  if (!opening) return { evidence };
  const record = plainValue(decodeCanonicalDocument(opening)) as OpeningRecord;
  return { evidence, record };
}

/** Read the private sources under the world reader. A guest never receives this object. */
export async function recordedGameFacts(
  client: PostgreSqlClient,
  visitor: WorldPartitionScope,
  owner: RuntimeAuthorizationContext,
  through: bigint,
  policy: ReturnType<typeof perceptionPolicyOf>,
  stances?: Parameters<typeof gameFacts>[2],
) {
  const { evidence, record } = await evidenceOf(client, visitor, owner, through);
  const facts = gameFacts(evidence, policy, stances);
  let arrival: WorldState | undefined;
  if (record) {
    let before = record.startState;
    for (const event of record.run.events) {
      const after = reduceWorldEvent(before, event);
      // Opening cognition remaps evidence references but retains the original deed subjects.
      const evidenceId = `opening:${visitor.worldId}:${event.eventId}`;
      facts.record(event.eventId, event, before, after, true, evidenceId);
      before = after;
    }
    arrival = before;
  }
  return { facts, arrival, record };
}

/** Only the caller's seats returned by gamesView can unlock this projection. */
export async function withGameKnowledge(
  read: SightedRead,
  games: Games,
): Promise<
  Omit<Games, "ended"> & {
    ended: (Games["ended"][number] & {
      knowledge?: Account & { opening?: ReturnType<typeof openingComparison> };
    })[];
  }
> {
  const { client, visitor, resources, state, head, authorization } = read;
  const wanted = new Set(
    games.ended
      .filter((game) => state.games?.ended.some((e) => e.gameId === game.id && e.revealKnowledge))
      .map((g) => g.id),
  );
  if (!wanted.size) return games;
  const owner: RuntimeAuthorizationContext = {
    tenantId: visitor.tenantId,
    principalId: decodeOpaqueId(`system:world:${visitor.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["private_cognition", "public_scene"] },
  };
  const policy = perceptionPolicyOf(
    resources.resources
      .filter((r) => r.kind === "policies")
      .map(({ id, version, path, content }) => ({
        id,
        version,
        value: decodeResource(content, path),
      })),
  );
  const stances = behaviorPolicy(resources)?.stances;
  const { facts, record } = await recordedGameFacts(client, visitor, owner, head, policy, stances);
  const accounts = new Map<string, Account>();
  let previous: WorldState | undefined;
  let beforeArrival = true;
  for await (const entry of sceneHistory(client, authorization, visitor, undefined, 0n, head, {
    describe: false,
    cues: [],
  })) {
    if (!entry) break;
    const { kernelEvent, event, state: after } = entry;
    if (
      beforeArrival &&
      event.type === VISITOR_TRANSITION &&
      event.principalId === authorization.principalId &&
      event.attribution.personaId === visitor.personaId &&
      event.attribution.worldMembershipId === visitor.worldMembershipId &&
      comesIn(decodeVisitorTransition(event))
    )
      beforeArrival = false;
    if (event.type === VISITOR_SOUND) facts.hearing(event.eventId);
    if (kernelEvent)
      facts.record(event.eventId, kernelEvent, previous ?? after, after, beforeArrival);
    previous = after;
    if (event.type !== VISITOR_COMMONS) continue;
    const end = gameEndingOf(event.payload);
    if (end?.revealKnowledge && wanted.delete(end.gameId))
      accounts.set(end.gameId, facts.view(after));
    if (!wanted.size) break;
  }
  const opening =
    accounts.size && record?.alternatives?.length
      ? openingComparison(record, policy, stances)
      : undefined;
  return {
    ...games,
    ended: games.ended.map((game) => {
      const knowledge = accounts.get(game.id);
      if (!knowledge) return game;
      if (!opening) return { ...game, knowledge };
      const lines = opening.alternatives.map(({ id, firstDifference }) =>
        firstDifference
          ? `${id} first differs at ${firstDifference.simulationTime} ms.`
          : `${id} changes nothing.`,
      );
      return {
        ...game,
        knowledge: { ...knowledge, opening, words: [knowledge.words, ...lines].join("\n") },
      };
    }),
  };
}
