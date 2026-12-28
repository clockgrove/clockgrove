import { personOf } from "@clockgrove/domain";
import { type GameWorld, resolveVisitorTarget } from "@clockgrove/kernel";
import type { JournalEventDraft } from "../journal.js";
import type { VisitorAct } from "../visitor/act.js";
import {
  VISITOR_HEARING,
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_USE,
} from "../visitor/events.js";
import { usingFamily } from "../visitor/families.list.js";
import { isRecord } from "../visitor/reading.js";
import type { GamesBefore } from "../world-continuation.js";
import { visitorActKind } from "./play-time.js";
import type { WorldCommandAppend } from "./types.js";

type Evidence = NonNullable<GameWorld["evidence"]>[number];

/** Capture the performer before a command combines several visitors' acts. */
export function withActEvidence(
  actor: VisitorAct,
  { type, payload }: { type: string; payload: unknown },
  result: WorldCommandAppend,
): WorldCommandAppend {
  if (result.outcome !== "committed" || result.tried?.fact.happens === false) return result;
  const by = personOf(actor);
  const evidence: Evidence[] = [...(result.gameEvidence ?? [])];
  let act = visitorActKind(type, payload);
  let thing: string | undefined;
  let container: string | undefined;
  // Read the resolved operand. A handle can differ between two players.
  const recordedType = usingFamily.commands.includes(type) ? VISITOR_USE : type;
  if (recordedType === VISITOR_USE || recordedType === VISITOR_MOBILITY) {
    const recorded = result.events.find((event) => event.type === recordedType)?.payload;
    if (isRecord(recorded)) {
      if (
        recordedType === VISITOR_USE &&
        typeof recorded.use === "string" &&
        typeof recorded.targetId === "string"
      ) {
        act = recorded.use;
        thing = recorded.targetId;
      }
      if (
        recordedType === VISITOR_MOBILITY &&
        isRecord(recorded.action) &&
        typeof recorded.action.objectId === "string" &&
        typeof recorded.action.kind === "string"
      ) {
        act = recorded.action.kind;
        thing = recorded.action.objectId;
        if (act === "placeInContainer" && typeof recorded.action.containerId === "string")
          container = recorded.action.containerId;
      }
    }
  }
  if (type === VISITOR_SENSE) {
    if (act === "listen" || act === "touch" || act === "smell" || act === "taste") {
      for (const event of result.events) {
        const fact = event.payload;
        if (
          event.type === VISITOR_SENSE &&
          isRecord(fact) &&
          fact.kind === "discovered" &&
          typeof fact.objectId === "string"
        )
          evidence.push({ ...by, is: "sensed", thing: fact.objectId });
      }
    } else if (
      isRecord(payload) &&
      isRecord(payload.action) &&
      typeof payload.action.target === "string"
    ) {
      // Lighting a lit lamp succeeds without a light-changed event.
      const target = resolveVisitorTarget(
        actor.policy,
        actor.current,
        actor,
        payload.action.target,
      );
      if (target.ok) thing = target.objectId;
    }
  }
  const event = result.events.find((one) => one.type === recordedType) ?? result.events[0];
  evidence.push({
    ...by,
    ...(event && { eventId: event.eventId }),
    is: "acted",
    act,
    ...(thing && { thing }),
    ...(container && { container }),
    space: actor.spaceId,
  });
  return { ...result, gameEvidence: evidence };
}

/** A change belongs to each recorded listener, even when the world itself caused it. */
export function listenerEvidence({ type, payload }: JournalEventDraft): GamesBefore["hearings"] {
  if (type !== VISITOR_HEARING || !isRecord(payload)) return [];
  const { personaId, principalId, worldMembershipId, kind, soundId } = payload;
  return typeof personaId === "string" &&
    typeof principalId === "string" &&
    typeof worldMembershipId === "string" &&
    typeof soundId === "string" &&
    (kind === "sound-stopped" || kind === "sound-returned")
    ? [{ personaId, principalId, worldMembershipId, is: kind, sound: soundId }]
    : [];
}
