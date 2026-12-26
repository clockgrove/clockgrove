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
  perceptionStateAtEvent,
  type ResolveAudienceOptions,
  resolveAudience,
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
  visitor?: VisitorObserver & { readonly policy: VisitorMap },
) {
  if (anchor.ceiling === "none") return;
  const input = perceptionInputOf(state, source, policy);
  if (!("event" in input) || input.recipientId !== undefined) return;
  const { event } = input;
  const outcome = resolveAudience(event, perceptionStateAtEvent(state), policy.policy, {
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
