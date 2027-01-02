import {
  createWorldState,
  DomainValidationError,
  giftFact,
  holdFact,
  parseDeliveryFact,
  parseHoldFact,
  parseStallFact,
  parseVisitorElementFact,
  parseVisitorTradeFact,
  parseWayFact,
  undoneFactOf,
  type VisitedPlace,
  type WorldState,
} from "@clockgrove/domain";
import {
  recallFactOf,
  recallRequestOf,
  spentDwells,
  type VisitorAmountDecision,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../journal-reader.js";
import { computePayloadHash } from "../journal-verification.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { ControlRecord } from "../world-command/record.js";
import type { WorldCommandAppend } from "../world-command/types.js";
import { refused, settling, type VisitorAct } from "./act.js";
import { perceivingActs, type RecordedActs } from "./deeds.js";
import { VISITOR_COMMONS } from "./events.js";
import { handMoves, type Movement } from "./mobility.js";
import { isRecord } from "./reading.js";

/** Sealed bookkeeping must not invalidate another player's observed revision. */
export function commonsRevision(revision: bigint, fact: unknown) {
  if (isRecord(fact)) {
    if (fact.action === "game-orders") return revision;
    if (fact.action === "game-turn" && isRecord(fact.turn) && fact.turn.closed === "everyone")
      return revision;
  }
  return revision + 1n;
}

/**
 * Records a decided `visitor.commons` act: the state it leaves, and `fact`, what the
 * journal keeps of it, with the private event `record` holds. Residents
 * perceive the act's events where `perceive` says so.
 */
export function recordFact(
  act: VisitorAct,
  decision:
    | { readonly ok: false; readonly code: string; readonly reason: string }
    | {
        readonly ok: true;
        readonly state: WorldState;
        readonly fact: object;
      },
  {
    places,
    perceive = false,
    acts,
    ...record
  }: Pick<ControlRecord, "announced" | "holding" | "randomState" | "receipt" | "settlement"> & {
    readonly places?: readonly VisitedPlace[];
    readonly perceive?: boolean;
    readonly acts?: RecordedActs;
  } = {},
): WorldCommandAppend {
  // The journal records a commons refusal as a policy denial; the caller gets its own code.
  if (!decision.ok) return { ...refused(decision), visitorDenial: "policy-denied" };
  const next = createWorldState({
    ...decision.state,
    revision: commonsRevision(act.state.revision, decision.fact),
  });
  const append = act.append(
    VISITOR_COMMONS,
    {
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      fact: decision.fact,
      ...(places && { places }),
      ...acts,
    },
    { ...record, changed: next },
  );
  if (acts && !perceive) return perceivingActs(act, append, next);
  return perceive ? act.perceiveEvents(append) : append;
}

/**
 * Records a decided change of amounts: what is used up is let go first, then the change itself, then
 * whose hands things are in. `give` instead moves one of them as an ordinary gift. `acts` is what the
 * change itself did.
 */
export function recordAmounts(
  act: VisitorAct,
  decision: VisitorAmountDecision,
  {
    acts,
    ...record
  }: Pick<ControlRecord, "receipt" | "randomState"> & { readonly acts?: RecordedActs } = {},
  give?: (state: WorldState) => Movement | WorldCommandAppend,
): WorldCommandAppend {
  if (!decision.ok) return recordFact(act, decision);
  const { personaId, spaceId, state } = act;
  const drops = decision.spent.map((objectId) => ({ kind: "drop", objectId }) as const);
  const putDown = handMoves(act, state, personaId, spaceId, drops);
  const revision = state.revision + BigInt(drops.length + 1);
  const next = createWorldState({ ...decision.state, revision });
  const movement = give?.(next);
  if (movement !== undefined && "outcome" in movement) return movement;
  const hands = give ? undefined : handMoves(act, next, personaId, spaceId, decision.hands);
  const changed = movement?.next ?? hands?.next ?? next;
  const { schedules } = act.locked.document;
  const spent = new Set(spentDwells(schedules, state, next).map(({ id }) => id));
  const append = act.append(
    VISITOR_COMMONS,
    {
      revision: revision.toString(),
      simulationTime: next.simulationTime.toString(),
      fact: decision.fact,
      ...acts,
    },
    {
      ...record,
      ...(movement?.payload.offered && {
        receipt: { ...record.receipt, giftId: movement.payload.offered.id },
      }),
      ...(putDown && { putDown }),
      ...(movement && { movement }),
      ...(hands && { hands }),
      changed,
      ...((act.policy.standingSounds?.length || act.perception?.policy.actors.length) && {
        settlement: { ...settling(act), action: { kind: "use", after: changed } },
      }),
      ...(spent.size > 0 && { remaining: schedules.filter(({ id }) => !spent.has(id)) }),
    },
  );
  return perceivingActs(act, append, movement?.next ?? next);
}

/** A `visitor.commons` event as its visitor gets it: what it did names owners they may not have found. */
export function commonsReceipt(event: StoredEvent): StoredEvent {
  const {
    work: _work,
    handling: _handling,
    exchange: _exchange,
    deeds,
    did,
    besidePartOf,
    miss,
    ...payload
  } = event.payload as RecordedActs & {
    fact?: unknown;
    work?: unknown;
    miss?: unknown;
  };
  if (
    isRecord(payload.fact) &&
    (payload.fact.action === "tell-vote" ||
      (payload.fact.action === "propose" && "witnesses" in payload.fact))
  ) {
    const { witnesses: _witnesses, residentId: _resident, weight: _weight, ...fact } = payload.fact;
    const shown = { ...payload, fact };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  const delivery = parseDeliveryFact(payload.fact);
  if (delivery) {
    const deliveryId =
      delivery.action === "delivery-offer" ? delivery.terms.deliveryId : delivery.deliveryId;
    const shown = {
      ...payload,
      fact: {
        action: delivery.action,
        deliveryId,
        ...(delivery.action === "delivery-offer" && delivery.acceptedBy && { accepted: true }),
      },
    };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  const trade = parseVisitorTradeFact(payload.fact);
  if (trade?.action === "trade-offer" && trade.offer.learnWant) {
    const { learnWant: _private, ...offer } = trade.offer;
    const shown = { ...payload, fact: { ...trade, offer } };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  if (trade?.action === "trade-accept" && trade.moves?.hands.some((hand) => hand.learn)) {
    const hands = trade.moves.hands.map(({ objectId, to }) => ({ objectId, to }));
    const shown = { ...payload, fact: { ...trade, moves: { ...trade.moves, hands } } };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  const gift = giftFact(payload.fact);
  if (gift) {
    const shown = { ...payload, fact: { kind: "gift", action: gift.action } };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  // The caller need not know a seed container's private id.
  if (recallRequestOf(payload.fact) || recallFactOf(payload.fact)) {
    const shown = { ...payload, fact: { kind: "recalled" } };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  // The undo fact carries every player's retained points for replay. Their own receipt tells them theirs.
  const undo = undoneFactOf(payload.fact);
  if (undo) {
    const { discarded: _private, ...visible } = undo;
    const shown = {
      ...payload,
      fact: {
        ...visible,
        kept: undo.kept.filter(
          (point) =>
            point.principalId === event.attribution.principalId &&
            point.worldMembershipId === event.attribution.worldMembershipId &&
            point.personaId === event.attribution.personaId,
        ),
      },
    };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  // The participants and the seller identity are journal details.
  const privateFact =
    holdFact(payload.fact) ??
    parseHoldFact(payload.fact) ??
    parseWayFact(payload.fact) ??
    parseStallFact(payload.fact);
  if (privateFact) {
    const shown = { ...payload, fact: { action: privateFact.action } };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  // A resolved contact names the setter and pack ids behind public handles.
  const contact = parseVisitorElementFact(payload.fact);
  if (contact) {
    const shown = { ...payload, fact: { kind: contact.kind, act: { kind: contact.act.kind } } };
    return { ...event, payload: shown, payloadHash: computePayloadHash(shown) };
  }
  return miss === undefined &&
    _handling === undefined &&
    deeds === undefined &&
    did === undefined &&
    besidePartOf === undefined
    ? event
    : { ...event, payload, payloadHash: computePayloadHash(payload) };
}

/**
 * Applies one recorded `visitor.commons` fact and the revision it took, or answers `undefined` when
 * `parse` says the fact is another family's.
 */
export function replayFact<Fact>(
  state: WorldState,
  payload: unknown,
  parse: (fact: unknown) => Fact | undefined,
  apply: (state: WorldState, fact: Fact) => WorldState,
): WorldState | undefined {
  const event = (payload ?? {}) as { revision?: unknown; simulationTime?: unknown; fact?: unknown };
  if (
    typeof event.revision !== "string" ||
    typeof event.simulationTime !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(event.simulationTime) ||
    !/^(0|[1-9][0-9]*)$/.test(event.revision) ||
    // An undo's event follows a state from before the acts it took back, whose revisions stay used.
    (undoneFactOf(event.fact)
      ? BigInt(event.revision) <= state.revision
      : event.revision !== commonsRevision(state.revision, event.fact).toString()) ||
    BigInt(event.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  const fact = parse(event.fact);
  if (fact === undefined) return undefined;
  const simulationTime = BigInt(event.simulationTime) as WorldState["simulationTime"];
  try {
    // A fact applies at its recorded time, as it was decided: the live clock may have moved past the
    // last journaled event without one of its own.
    const at = createWorldState({ ...state, simulationTime });
    const revision = BigInt(event.revision);
    return createWorldState({ ...apply(at, fact), revision, simulationTime });
  } catch (error) {
    if (error instanceof DomainValidationError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
}
