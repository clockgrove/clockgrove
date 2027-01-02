// package-export: *

import type { WorldState } from "@clockgrove/domain";
import {
  type PerceptionSourceEvent,
  partiesKnownTo,
  perceptionInputOf,
  roomAcoustics,
  type UseSource,
  type WorldPerceptionPolicy,
} from "../cognition/perceptions.js";
import type { VisitorObserver } from "../visitor/knowledge.js";
import { visitorDark } from "../visitor/light.js";
import type { VisitorMap } from "../visitor/map.js";
import { visitorItem, visitorItemById } from "../visitor/things.js";
import {
  type DetailLevel,
  PERCEPTION_EVENT_VERSION,
  type ResolveAudienceOptions,
  resolveAudience,
  resolveDelivery,
} from "./resolver.js";

export type PerceptionAnchor = NonNullable<ResolveAudienceOptions["anchor"]> & {
  /** The caller combines source visibility and the authenticated scene ceiling. */
  readonly ceiling: DetailLevel | "none";
};

/** Project one public event from post-event state without writing an observer into the world. */
export function resolveAnchoredPerception(
  state: WorldState,
  source: PerceptionSourceEvent | UseSource,
  policy: WorldPerceptionPolicy,
  anchor: PerceptionAnchor,
  observer:
    | (VisitorObserver & { readonly policy: VisitorMap })
    | "recorded-light"
    | "no-visitor-map"
    | "sound-only",
) {
  if (anchor.ceiling === "none") return;
  const input = perceptionInputOf(state, source, policy);
  if (!("event" in input) || input.recipientId !== undefined) return;
  const { event } = input;
  const outcome = resolveDelivery(event, state, policy.policy, {
    ...roomAcoustics(policy, event.spaceId, state),
    anchor,
  });
  if (!outcome.ok) return;
  const reason = outcome.value.reasons.find(
    (item) => item.observerKind === "actor" && item.observerId === anchor.observerId,
  );
  const sensed = outcome.value.perceptions.find((item) => item.observerId === anchor.observerId);
  if (!sensed || reason?.outcome !== "included") return;
  const detailLevel = anchor.ceiling === "reduced" ? "reduced" : sensed.detailLevel;
  const visitor = typeof observer === "string" ? undefined : observer;
  const dark = visitor && visitorDark(visitor.policy, anchor.spaceId, state, visitor.senses);
  if (dark && sensed.modality === "sight") return;
  function publicId(id: string | null) {
    if (!visitor || !id) return id;
    const item = visitorItemById(visitor.policy, id);
    return item ? visitorItem(visitor.policy, visitor, item, !dark)?.id : id;
  }
  const parties = partiesKnownTo(state, event, anchor.observerId);
  const actorId = publicId(parties.actorId);
  const targetId = publicId(parties.targetId);
  return {
    resolverVersion: outcome.value.resolverVersion,
    reasonCode: reason.code,
    modality: sensed.modality,
    detailLevel,
    simulationTime:
      "kernelEvent" in source ? source.kernelEvent.simulationTime : state.simulationTime,
    spaceId: anchor.spaceId,
    ...(detailLevel === "full" && actorId ? { actorId } : {}),
    ...(detailLevel === "full" && targetId ? { targetId } : {}),
  };
}

// Resolve public cues, roster entries and visitor speech at the observer’s anchor.
export function senseSubject(
  state: WorldState,
  policy: WorldPerceptionPolicy,
  anchor: PerceptionAnchor,
  subject: WorldState["entities"][number] | undefined,
  eventId: string,
  modality: "sound" | "sight",
) {
  const target = subject ?? visitorAtOrigin(state, anchor);
  const source = subject ? state : { ...state, entities: [...state.entities, target] };
  return resolveAudience(
    {
      version: PERCEPTION_EVENT_VERSION,
      type: "object.created",
      eventId,
      modality,
      sourceRevision: state.revision,
      spaceId: target.spaceId,
      actorId: null,
      targetId: target.objectId,
      regionIds: [],
    },
    source,
    policy.policy,
    {
      anchor,
      ...roomAcoustics(policy, target.spaceId, state),
    },
  );
}

export function hasFullDetail(result: ReturnType<typeof senseSubject>, observerId: string) {
  return (
    result.ok &&
    result.value.perceptions.some(
      (item) => item.observerId === observerId && item.detailLevel === "full",
    )
  );
}

// Visitors share the reader's room origin. Give the resolver a read-only target
// there, so even a room without physical entities uses the installed sensory rules.
function visitorAtOrigin(state: WorldState, anchor: PerceptionAnchor) {
  const reference = state.entities.find((entity) => entity.spaceId === anchor.spaceId)?.pose;
  return {
    objectId: `visitor:${anchor.observerId}`,
    spaceId: anchor.spaceId,
    pose: {
      frameId: reference?.frameId ?? anchor.spaceId,
      frameVersion: reference?.frameVersion ?? 1,
      coordinates: reference?.coordinates.map(() => 0n) ?? [0n, 0n],
    },
  };
}
