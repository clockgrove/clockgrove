import {
  type CognitiveEventDraft,
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodeOpaqueId,
  decodePerceptionRecorded,
  decodeRelationshipRevised,
} from "@clockgrove/contracts";
import {
  beliefIdOf,
  beliefRevisionId,
  canonicalBytes,
  episodeIdOf,
  perceptionIdOf,
  relationshipIdOf,
  relationshipRevisionId,
  sha256Hex,
} from "@clockgrove/kernel";
import { decodeCanonicalDocument, encodeCanonicalNode } from "./canonical-node.js";
import { computePayloadHash } from "./journal-verification.js";
import { plainValue } from "./partition-state.js";
import type { GenesisBirth } from "./world-provisioning-ports.js";

export function openingRecord(text: string) {
  return plainValue(decodeCanonicalDocument(text)) as {
    artifact: { contentHash: string };
    durationMs: bigint;
    run: {
      startStateHash: string;
      finalStateHash: string;
      finalState: GenesisBirth["state"];
      events: readonly { eventId: string; type: string }[];
    };
    resume: Pick<GenesisBirth, "schedules" | "randomState"> & {
      cooldowns: unknown;
      carried?: unknown;
      heldGroup: unknown;
    };
    cognitiveEvents: readonly { draft: CognitiveEventDraft }[];
  };
}

const references = new Set([
  "id",
  "sourceEventId",
  "perceptionId",
  "episodeId",
  "beliefId",
  "relationshipId",
  "previousRevisionId",
  "consolidationId",
  "firstRevisionId",
  "lastRevisionId",
  "grantEventId",
]);

// A source is still addressable in the immutable pack. Its private name also makes
// perceptionIdOf and episodeIdOf unique under the tenant-wide event key.
export function openingEvidence(
  record: ReturnType<typeof openingRecord>,
  world: { worldId: string; timelineId: string },
) {
  const { worldId, timelineId } = world;
  const { resume } = record;
  if (resume.heldGroup !== null) throw new TypeError("opening ended with unfinished rule work");
  const ids = new Map<string, string>();
  for (const { eventId } of record.run.events) ids.set(eventId, `opening:${worldId}:${eventId}`);
  function source(id: string) {
    const named = ids.get(id);
    if (!named) throw new TypeError("opening evidence has no source");
    return named;
  }
  // Relationships can precede the perception they cite within a kernel call.
  // Allocate every identity before projecting any references.
  for (const { draft } of record.cognitiveEvents) {
    const { eventId, actorId, payload } = draft;
    if (draft.type === "PerceptionRecorded") {
      ids.set(
        eventId,
        perceptionIdOf(source(decodePerceptionRecorded(payload).sourceEventId), actorId),
      );
    } else if (draft.type === "EpisodeRecorded") {
      ids.set(eventId, episodeIdOf(source(decodeEpisodeRecorded(payload).sourceEventId), actorId));
    } else if (draft.type === "BeliefRevised") {
      const belief = decodeBeliefRevised(payload);
      const id = beliefIdOf(worldId, actorId, belief.proposition);
      ids.set(belief.beliefId, id);
      ids.set(eventId, beliefRevisionId(id, timelineId, belief.revision));
    } else if (draft.type === "RelationshipRevised") {
      const edge = decodeRelationshipRevised(payload);
      const id = relationshipIdOf(worldId, edge.fromActorId, edge.toActorId, edge.type);
      ids.set(edge.relationshipId, id);
      ids.set(eventId, relationshipRevisionId(id, timelineId, edge.revision));
    } else if (
      draft.type === "ConsolidationRecorded" ||
      draft.type === "EpisodeAccessibilityChanged"
    ) {
      const prefix = draft.type === "ConsolidationRecorded" ? "consolidation" : "accessibility";
      ids.set(eventId, `${prefix}:${sha256Hex(canonicalBytes([worldId, eventId]))}`);
    } else throw new TypeError("unexpected opening cognition");
  }
  const drafts = record.cognitiveEvents.map(({ draft }) => {
    // Only reference fields change. Never substitute in speech, labels or actor names.
    const payload = JSON.parse(JSON.stringify(draft.payload), (key, value: unknown) => {
      if (
        Array.isArray(value) &&
        ["perceptionIds", "revisionIds", "committedEventIds"].includes(key)
      ) {
        const mapped = value.map((id: string) => ids.get(id) ?? id);
        return key === "committedEventIds" ? mapped.sort() : mapped;
      }
      return typeof value === "string" && references.has(key) ? (ids.get(value) ?? value) : value;
    }) as CognitiveEventDraft["payload"];
    return {
      ...draft,
      eventId: decodeOpaqueId(source(draft.eventId), "EventId"),
      payload,
      payloadHash: computePayloadHash(payload),
    };
  });
  return {
    drafts,
    carry: {
      cooldowns: encodeCanonicalNode(resume.cooldowns),
      ...(resume.carried === undefined ? {} : { depth: encodeCanonicalNode(resume.carried) }),
    },
  };
}
