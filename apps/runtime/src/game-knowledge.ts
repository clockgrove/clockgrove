import {
  decodeCanonicalDocument,
  gameEndingOf,
  plainValue,
  type RuntimeAuthorizationContext,
  VISITOR_COMMONS,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  decodeBeliefRevised,
  decodeOpaqueId,
  decodePerceptionRecorded,
} from "@clockgrove/contracts";
import { reduceWorldEvent, type WorldEvent, type WorldState } from "@clockgrove/domain";
import { type gamesView, perceptionPolicyOf } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlWorldProvisioningStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { type Evidence, gameFacts } from "./game-facts.js";
import { sceneHistory } from "./scene-perception-history.js";
import type { SightedRead } from "./visitor-looks/family.js";
import { behaviorPolicy } from "./visitor-plot.js";

type Games = ReturnType<typeof gamesView>;
type Account = ReturnType<ReturnType<typeof gameFacts>["view"]>;

async function evidenceOf(
  client: PostgreSqlClient,
  visitor: WorldPartitionScope,
  authorization: RuntimeAuthorizationContext,
) {
  const evidence: Evidence = { witnesses: new Map(), revisions: new Map() };
  const { tenantId, worldId, timelineId } = visitor;
  const opening = await new PostgreSqlWorldProvisioningStore(client).readOpening({
    authorization,
    worldId,
    timelineId,
  });
  await withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      `SELECT b.actor_id, b.payload, e.payload->>'sourceEventId' AS source
       FROM clockgrove.cognitive_events b
       JOIN clockgrove.cognitive_events e ON e.tenant_id=b.tenant_id AND e.world_id=b.world_id
         AND e.timeline_id=b.timeline_id AND e.actor_id=b.actor_id AND e.event_id=b.payload->>'episodeId'
       WHERE b.tenant_id=$1 AND b.world_id=$2 AND b.timeline_id=$3
         AND b.event_type='BeliefRevised' AND e.event_type='EpisodeRecorded'
       ORDER BY b.actor_id,b.actor_sequence`,
      [tenantId, worldId, timelineId],
    );
    for (const row of rows as { actor_id: string; payload: unknown; source: string }[]) {
      const list = evidence.revisions.get(row.source) ?? [];
      list.push({ actor: row.actor_id, belief: decodeBeliefRevised(row.payload) });
      evidence.revisions.set(row.source, list);
    }
  });
  if (!opening) return { evidence };
  const record = plainValue(decodeCanonicalDocument(opening)) as {
    startState: WorldState;
    run: { events: (WorldEvent & { eventId: string })[] };
    cognitiveEvents: { draft: { actorId: string; type: string; payload: unknown } }[];
  };
  for (const { draft } of record.cognitiveEvents) {
    if (draft.type !== "PerceptionRecorded") continue;
    const sense = decodePerceptionRecorded(draft.payload);
    if (!sense.perceived) continue;
    const id = `opening:${worldId}:${sense.sourceEventId}`;
    const list = evidence.witnesses.get(id) ?? [];
    list.push({ actor: draft.actorId, sense });
    evidence.witnesses.set(id, list);
  }
  return { evidence, record };
}

/** Read the private sources under the world reader. A guest never receives this object. */
export async function recordedGameFacts(
  client: PostgreSqlClient,
  visitor: WorldPartitionScope,
  owner: RuntimeAuthorizationContext,
  policy: ReturnType<typeof perceptionPolicyOf>,
  stances?: Parameters<typeof gameFacts>[2],
) {
  const { evidence, record } = await evidenceOf(client, visitor, owner);
  const facts = gameFacts(evidence, policy, stances);
  let arrival: WorldState | undefined;
  if (record) {
    let before = record.startState;
    for (const event of record.run.events) {
      const after = reduceWorldEvent(before, event);
      facts.record(`opening:${visitor.worldId}:${event.eventId}`, event, before, after, true);
      before = after;
    }
    arrival = before;
  }
  return { facts, arrival };
}

/** Only the caller's seats returned by gamesView can unlock this projection. */
export async function withGameKnowledge(read: SightedRead, games: Games) {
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
  const { facts } = await recordedGameFacts(
    client,
    visitor,
    owner,
    policy,
    behaviorPolicy(resources)?.stances,
  );
  const accounts = new Map<string, Account>();
  let previous: WorldState | undefined;
  for await (const entry of sceneHistory(client, authorization, visitor, undefined, 0n, head, {
    describe: false,
    cues: [],
  })) {
    if (!entry) break;
    const { kernelEvent, event, state: after } = entry;
    if (kernelEvent) facts.record(event.eventId, kernelEvent, previous ?? after, after, false);
    previous = after;
    if (event.type !== VISITOR_COMMONS) continue;
    const end = gameEndingOf(event.payload);
    if (end?.revealKnowledge && wanted.delete(end.gameId))
      accounts.set(end.gameId, facts.view(after));
    if (!wanted.size) break;
  }
  return {
    ...games,
    ended: games.ended.map((game) => {
      const knowledge = accounts.get(game.id);
      return knowledge ? { ...game, knowledge } : game;
    }),
  };
}
