import {
  findEntity,
  handedOver,
  isBuiltInKind,
  isCharacter,
  type TradeSide,
  visitorKey,
  visitorTradeHolder,
  type WorldBehaviorPolicy,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import { withAmounts } from "../visitor/amounts.js";
import { visitorsOf } from "../visitor/bodies.js";
import type { InstalledMap } from "../visitor/possessions.js";
import { carriedStore, settleReturn } from "./held-trades.js";

import { scheduledRoundAt } from "./resident-rounds.js";

/** Attempt a single local gift. The next decision sees only what remains in hand. */
export function residentDelivery(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  installed: InstalledMap | undefined,
  busy: (id: string) => boolean,
) {
  const due = state.deliveries
    ?.filter(
      (d) =>
        d.acceptedAt !== undefined &&
        d.debtor.kind === "character" &&
        d.deadline > state.simulationTime,
    )
    .sort((a, b) => (a.deadline === b.deadline ? 0 : a.deadline < b.deadline ? -1 : 1));
  if (!due?.length) return;
  const map = installed && { ...installed, ...withAmounts(installed, policy.amounts, state) };
  for (const { debtor, creditor, give, remaining, deadline } of due) {
    if (debtor.kind !== "character" || busy(debtor.objectId)) continue;
    const actor = findEntity(state.entities, debtor.objectId);
    if (!isCharacter(actor) || actor.movement?.status === "active") continue;
    const spaceId = actor.spaceId;
    let learnReturn: string | undefined;
    if (creditor.kind === "persona") {
      const here = visitorsOf(state)
        .using(creditor.personaId)
        .filter((b) => b.spaceId === spaceId && !b.steppedOut);
      if (!here.length) continue;
      if (here.length === 1) learnReturn = visitorKey(here[0]!);
    } else {
      const other = findEntity(state.entities, creditor.objectId);
      if (!isCharacter(other) || other.spaceId !== spaceId || other.movement?.status === "active")
        continue;
    }
    const { objectId: actorId } = actor;
    // Let an already scheduled handover produce its ordinary gift and perceptions.
    if ("objectId" in give && creditor.kind === "character") {
      const round = installed?.residentRounds?.find((r) => r.actorId === actorId);
      if (round) {
        const cursor = state.residentRounds?.find((r) => r.actorId === actorId);
        const step = round.steps[cursor?.index ?? 0];
        if (
          step?.kind === "give" &&
          step.objectId === give.objectId &&
          step.recipientId === creditor.objectId
        ) {
          const at = scheduledRoundAt(state, actorId, round, cursor);
          if (at != null && at < deadline) continue;
        }
      }
    }
    let receiveObjectId: string | undefined;
    let limit = remaining;
    if ("kind" in give && isBuiltInKind(give.kind)) {
      const target =
        carriedStore(
          state,
          creditor,
          give.kind,
          (r) => r.capacity === undefined || r.capacity > r.quantity,
        ) ??
        (creditor.kind === "persona"
          ? visitorTradeHolder(policy, state, creditor.personaId, give.kind)
          : undefined);
      const store = target && findEntity(state.entities, target.objectId);
      if (!store?.resource) continue;
      receiveObjectId = store.objectId;
      if (store.resource.capacity !== undefined)
        limit = Math.min(limit, store.resource.capacity - store.resource.quantity);
      if (limit <= 0) continue;
    }
    const candidates: TradeSide[] =
      "objectId" in give
        ? [give]
        : state.entities.flatMap(({ objectId, resource, spaceId: where }) =>
            where === spaceId && resource?.kind === give.kind && resource.quantity > 0
              ? [{ objectId, kind: give.kind, quantity: Math.min(limit, resource.quantity) }]
              : [],
          );
    for (const side of candidates) {
      if (
        handedOver(state, side, receiveObjectId).some((id) =>
          withheldFrom(state, policy.ownership, id, debtor),
        )
      )
        continue;
      const result = settleReturn({
        state,
        policy,
        map,
        spaceId,
        self: debtor,
        payer: debtor,
        offerer: creditor,
        side,
        receiveObjectId,
        learnReturn,
        gift: true,
      });
      if (result.ok) return { actorId, creditor, moves: result.moves };
    }
  }
  return undefined;
}
