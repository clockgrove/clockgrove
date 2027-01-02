import { type CanonicalNode, decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import { computePayloadHash } from "./journal-verification.js";
import { CLOCK_POLICY_CHANGED } from "./timeline-clock.js";
import { VISITOR_COMMONS, VISITOR_TRANSITION } from "./visitor/events.js";
import { isHarmChoice } from "./visitor/harm-choice.js";
import { isRecord } from "./visitor/reading.js";

/** Whether a stored document, canonical nodes included, holds an act's `beliefRef`. */
export function namesActBelief(document: unknown): boolean {
  return JSON.stringify(document)?.includes('"beliefRef"') ?? false;
}

/** The journal needs exact vitals for replay. Public readers get the physical event alone. */
export function withoutPlayerVitals(payload: Readonly<Record<string, unknown>>) {
  const node = payload.kernelEvent;
  if (
    !Array.isArray(node) ||
    !/"(playerVitals|waterHarm|harm|refusal|views|danger|dangerWarning)"/u.test(
      JSON.stringify(node),
    )
  )
    return payload;
  const { playerVitals, waterHarm, ...event } = decodeCanonicalNode(node) as Record<
    string,
    unknown
  >;
  if (event.type === "wellbeing.integrated" && isRecord(event.payload)) {
    const { danger: _, dangerWarning: _warning, ...physical } = event.payload;
    return { ...payload, kernelEvent: encodeCanonicalNode({ ...event, payload: physical }) };
  }
  if (event.type === "lift.carried" && isRecord(event.payload)) {
    const { views, ...physical } = event.payload;
    return { ...payload, kernelEvent: encodeCanonicalNode({ ...event, payload: physical }) };
  }
  if (
    typeof event.type === "string" &&
    (event.type.startsWith("resident.") ||
      event.type === "structure.damaged" ||
      event.type === "elements.changed") &&
    isRecord(event.payload)
  ) {
    const { refusal, damage, ...rest } = event.payload;
    if (refusal !== undefined || (isRecord(damage) && damage.harm)) {
      event.payload = rest;
      if (event.type !== "resident.stepped" && isRecord(damage)) {
        const { harm: _, ...physical } = damage;
        event.payload = { ...rest, damage: physical };
      }
      return { ...payload, kernelEvent: encodeCanonicalNode(event) };
    }
  }
  return playerVitals === undefined && waterHarm === undefined
    ? payload
    : { ...payload, kernelEvent: encodeCanonicalNode(event) };
}

/**
 * An act on a belief, or the choice of one, does not say which belief led to it. The journal keeps
 * the event whole; the belief is read under `private_cognition` (`/v1/runtime/decision-cognition`).
 */
function withoutActBelief<
  E extends { readonly type: string; readonly payload: unknown; readonly payloadHash: string },
>(event: E): E {
  if (event.payload === null || typeof event.payload !== "object") return event;
  let payload = withoutPlayerVitals(event.payload as Readonly<Record<string, unknown>>);
  const node = payload.kernelEvent;
  if (
    (event.type === "belief.acted" || event.type === "routine.selected") &&
    Array.isArray(node) &&
    namesActBelief(node)
  ) {
    payload = { ...payload, kernelEvent: encodeCanonicalNode(redacted(decodeCanonicalNode(node))) };
  }
  if (payload === event.payload) return event;
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

const CARGO_EVENTS: readonly string[] = ["place.departed", "place.arrived", "place.returned"];

/**
 * Someone's crossing to another place without what the characters going have heard on their stances,
 * and without what a player who goes knows and needs, or who they are there.
 */
function withoutCarriedMinds<E extends Parameters<typeof withoutActBelief>[0]>(event: E): E {
  const recorded = event.payload as { readonly kernelEvent: CanonicalNode };
  const crossed = decodeCanonicalNode(recorded.kernelEvent) as {
    readonly payload: {
      readonly cargo: Readonly<Record<string, unknown>>;
      readonly player?: object;
      readonly fromDeepWater?: true;
    };
  };
  const { player, fromDeepWater, ...told } = crossed.payload;
  const { stances, visitor, companions, residentRounds, roundReturn, ...cargo } = told.cargo;
  if (
    fromDeepWater === undefined &&
    residentRounds === undefined &&
    roundReturn === undefined &&
    stances === undefined &&
    visitor === undefined &&
    companions === undefined &&
    player === undefined
  )
    return event;
  const kernelEvent = encodeCanonicalNode({ ...crossed, payload: { ...told, cargo } });
  const payload = { ...recorded, kernelEvent };
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

/** A player's coming in without how they were when they left the world from another of its places. */
function withoutFormerSelf<E extends Parameters<typeof withoutActBelief>[0]>(event: E): E {
  const { from, arrivalWay, waterHarm, places, forGood, ...payload } = event.payload as Readonly<
    Record<string, unknown>
  >;
  return places === undefined &&
    from === undefined &&
    arrivalWay === undefined &&
    waterHarm === undefined &&
    forGood === undefined
    ? event
    : { ...event, payload, payloadHash: computePayloadHash(payload) };
}

/**
 * A committed event as command and inspection surfaces carry it. A character's answer by its stances
 * says there only who answered: what it believes, and whether it kept something, dodged or lied, stay
 * in the journal ([stances](../../kernel/docs/stances.md)), as does what it takes of them to another place.
 */
export function withoutBeliefs<E extends Parameters<typeof withoutActBelief>[0]>(event: E): E {
  if (isHarmChoice(event)) {
    const payload = {};
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  }
  // An authored drop list can name undiscovered objects. Only replay needs the rule and frame.
  if (
    event.type === "visitor.care" &&
    isRecord(event.payload) &&
    ("setback" in event.payload || "fall" in event.payload)
  ) {
    const {
      places: _places,
      setback: _rule,
      wakeFrameId: _frame,
      fall: _fall,
      ...payload
    } = event.payload;
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  }
  // An undo can retain another speaker's claim and identity for replay.
  if (
    (event.type === VISITOR_COMMONS || event.type === CLOCK_POLICY_CHANGED) &&
    isRecord(event.payload)
  ) {
    if ("places" in event.payload) return withoutFormerSelf(event);
    if ("battleHarm" in event.payload) {
      const { battleHarm: _private, ...payload } = event.payload;
      return { ...event, payload, payloadHash: computePayloadHash(payload) };
    }
    const recorded = event.payload.fact;
    if (isRecord(recorded) && recorded.action === "undone" && "closures" in recorded) {
      const { closures: _closures, ...fact } = recorded;
      const payload = { ...event.payload, fact };
      return { ...event, payload, payloadHash: computePayloadHash(payload) };
    }
  }
  if (CARGO_EVENTS.includes(event.type)) return withoutCarriedMinds(withoutActBelief(event));
  if (event.type === VISITOR_TRANSITION) return withoutFormerSelf(event);
  if (event.type !== "social.answered") return withoutActBelief(event);
  const recorded = event.payload as { readonly kernelEvent: CanonicalNode };
  const answered = decodeCanonicalNode(recorded.kernelEvent) as {
    readonly payload: { readonly actorId: string };
  };
  const kernelEvent = encodeCanonicalNode({
    ...answered,
    payload: { actorId: answered.payload.actorId },
  });
  const payload = { ...recorded, kernelEvent };
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

/** Retained routine drafts without the things and beliefs of the acts on beliefs they weighed. */
export function draftsWithoutActBeliefs(drafts: CanonicalNode): CanonicalNode {
  if (!namesActBelief(drafts)) return drafts;
  const refs = new Set<unknown>();
  const shown = redacted(decodeCanonicalNode(drafts), refs) as readonly {
    readonly decision: { readonly beliefRefs: readonly string[] };
  }[];
  return encodeCanonicalNode(
    shown.map((draft) => ({
      ...draft,
      decision: {
        ...draft.decision,
        beliefRefs: draft.decision.beliefRefs.filter((ref) => !refs.has(ref)),
      },
    })),
  );
}

/** A copy with every `beliefRef` left out, and the `thingId` beside it; `refs` collects them. */
function redacted(value: unknown, refs?: Set<unknown>): unknown {
  if (Array.isArray(value)) return value.map((item) => redacted(item, refs));
  if (typeof value !== "object" || value === null) return value;
  const { beliefRef, thingId, ...rest } = value as Readonly<Record<string, unknown>>;
  if (beliefRef !== undefined) refs?.add(beliefRef);
  const kept = beliefRef === undefined && thingId !== undefined ? { ...rest, thingId } : rest;
  return Object.fromEntries(Object.entries(kept).map(([key, item]) => [key, redacted(item, refs)]));
}
