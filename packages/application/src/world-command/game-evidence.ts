import {
  borneBy,
  type GamePerson,
  gameCharacterSeat,
  type PersonEventData,
  personOf,
  returnExit,
  sameHolder,
} from "@clockgrove/domain";
import {
  actingHolder,
  type GameWorld,
  resolveVisitorTarget,
  visitorItemById,
} from "@clockgrove/kernel";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { JournalEventDraft } from "../journal.js";
import { plainValue } from "../partition-state.js";
import type { VisitorAct } from "../visitor/act.js";
import {
  VISITOR_HEARING,
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_USE,
} from "../visitor/events.js";
import {
  fasteningFamily,
  usingFamily,
  VISITOR_EXAMINED,
  VISITOR_FASTENING,
  VISITOR_MEDIA,
  VISITOR_MOVE,
  VISITOR_WRITTEN,
} from "../visitor/families.list.js";
import { isRecord } from "../visitor/reading.js";
import type { GamesBefore } from "../world-continuation.js";
import { perceivedSubjects } from "./game-perceptions.js";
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
  return {
    ...result,
    gameEvidence: [
      ...(result.gameEvidence ?? []),
      ...perceivedSubjects(actor, result),
      ...performedActs(actor, { type, payload }, result.events),
    ],
  };
}

/** Resolved operands and the actual performer, before an act is combined with other responses. */
export function performedActs(
  actor: VisitorAct,
  { type, payload }: { type: string; payload: unknown },
  events: readonly JournalEventDraft[],
): Evidence[] {
  const by = personOf(actor);
  const evidence: Evidence[] = [];
  let act = visitorActKind(type, payload);
  let thing: string | undefined;
  let container: string | undefined;
  // Asking alone does not lift anything. The last agreement raises it for all bearers.
  if (act === "lift") return evidence;
  // Read the resolved operand. A handle can differ between two players.
  const fastening = fasteningFamily.commands.includes(type);
  const recordedType = usingFamily.commands.includes(type)
    ? VISITOR_USE
    : fastening
      ? VISITOR_FASTENING
      : type;
  const event =
    events.find((one) => one.type === recordedType) ??
    (fastening ? events.find((one) => one.type === VISITOR_MOBILITY) : undefined) ??
    events[0];
  const recorded = event?.payload;
  if (event && isRecord(recorded)) {
    if (
      recordedType === VISITOR_USE &&
      typeof recorded.use === "string" &&
      typeof recorded.targetId === "string"
    ) {
      act = recorded.use;
      thing = recorded.targetId;
    } else if (
      recordedType === VISITOR_MOBILITY &&
      isRecord(recorded.action) &&
      typeof recorded.action.objectId === "string" &&
      typeof recorded.action.kind === "string"
    ) {
      act = recorded.action.kind;
      thing = recorded.action.objectId;
      if (act === "placeInContainer" && typeof recorded.action.containerId === "string")
        container = recorded.action.containerId;
    } else if (
      [VISITOR_EXAMINED, VISITOR_MEDIA, VISITOR_WRITTEN].includes(event.type) &&
      typeof recorded.objectId === "string"
    ) {
      thing = recorded.objectId;
    } else if (isRecord(recorded.fact) && recorded.fact.action === act) {
      const subject =
        recorded.fact.plantId ??
        recorded.fact.objectId ??
        recorded.fact.targetId ??
        recorded.fact.goodsId;
      if (typeof subject === "string") thing = subject;
    } else if (fastening && isRecord(payload)) {
      // A held board or brace is recorded as a move. A loose one changes the fastening directly.
      const target =
        recorded.barTarget ??
        (isRecord(recorded.bar) ? recorded.bar.targetId : undefined) ??
        recorded.targetId ??
        recorded.bracedAt ??
        recorded.exit;
      if (typeof target === "string") thing = target;
      else if (act === "brace" && typeof payload.exit === "string") thing = payload.exit;
      else if (isRecord(recorded.latch)) {
        const latch = recorded.latch;
        const on = actor.policy.fastenings?.find((one) => one.id === latch.id)?.on;
        // The latch can be declared on the other side of the passage.
        if (on && "entityId" in on) thing = on.entityId;
        else if (typeof payload.target === "string") thing = payload.target;
      }
      if (
        act === "force" &&
        thing &&
        typeof recorded.toolId === "string" &&
        visitorItemById(actor.policy, recorded.toolId)?.toolUses?.includes("pry")
      )
        evidence.push({
          ...by,
          is: "acted",
          act: "pry",
          thing,
          eventId: event.eventId,
          space: actor.spaceId,
        });
    }
  }
  if (type === VISITOR_SENSE) {
    if (act === "listen" || act === "touch" || act === "smell" || act === "taste") {
      for (const event of events) {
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
      const target = resolveVisitorTarget(
        actor.policy,
        actor.current,
        actor,
        payload.action.target,
      );
      if (target.ok) thing = target.objectId;
    }
  }
  // A lock that opens to a word was unfastened by whoever spoke it.
  for (const { type: opened, payload: told, eventId } of events) {
    if (opened !== "fastenings.opened" || !isRecord(told) || !told.kernelEvent) continue;
    const { ids } = (
      plainValue(decodeCanonicalNode(told.kernelEvent as never)) as {
        payload: { ids: readonly string[] };
      }
    ).payload;
    for (const { id, on } of actor.policy.fastenings ?? []) {
      if (!ids.includes(id)) continue;
      const lock =
        "entityId" in on
          ? on.entityId
          : on.spaceId === actor.spaceId
            ? on.exit
            : returnExit(actor.policy.spaces, on.spaceId, on.exit);
      evidence.push({
        ...by,
        is: "acted",
        act: "unfasten",
        ...(lock && { thing: lock }),
        eventId,
        space: actor.spaceId,
      });
    }
  }
  // Whoever bears the load along crosses the way with the one who leads.
  const alongside = type === VISITOR_MOVE ? bearersWith(actor) : [];
  for (const person of [by, ...alongside])
    evidence.push({
      ...person,
      ...(event && { eventId: event.eventId }),
      is: "acted",
      act,
      ...(thing && { thing }),
      ...(container && { container }),
      space: actor.spaceId,
    });
  return evidence;
}

/** The others who bear a thing with the actor, as the way was taken. */
function bearersWith({ state, locked, ...actor }: VisitorAct): GamePerson[] {
  const self = actingHolder(actor);
  return (borneBy(state, self)?.bearers ?? []).flatMap((bearer) => {
    if (sameHolder(bearer, self)) return [];
    if (bearer.kind === "character") return [personOf(gameCharacterSeat(bearer.objectId))];
    const body = (locked.players ?? locked.visitorListeners)?.find(
      ({ personaId }) => personaId === bearer.personaId,
    );
    return body ? [personOf(body)] : [];
  });
}

/** A return is heard individually. Stopping a sound is credited at its source. */
export function listenerEvidence({ type, payload }: JournalEventDraft): GamesBefore["hearings"] {
  if (type !== VISITOR_HEARING || !isRecord(payload)) return [];
  const { personaId, principalId, worldMembershipId, kind, soundId } = payload;
  return typeof personaId === "string" &&
    typeof principalId === "string" &&
    typeof worldMembershipId === "string" &&
    typeof soundId === "string" &&
    kind === "sound-returned"
    ? [{ personaId, principalId, worldMembershipId, is: kind, sound: soundId }]
    : [];
}

/** A joint act belongs to every bearer, even when a resident set the thing down. */
export function jointEvidence(
  events: readonly JournalEventDraft[],
  players: readonly (GamePerson & { readonly spaceId?: string })[],
  placeOf: (id: string) => string | undefined,
): Evidence[] {
  const evidence: Evidence[] = [];
  for (const { type, payload, eventId } of events) {
    if (type !== "lift.set-down" && type !== "lift.raised") continue;
    if (!isRecord(payload) || !payload.kernelEvent) continue;
    const told = plainValue(decodeCanonicalNode(payload.kernelEvent as never)) as Extract<
      PersonEventData,
      { type: typeof type }
    >;
    const { bearers, objectId } = told.payload;
    for (const bearer of bearers) {
      const player =
        bearer.kind === "character"
          ? { ...gameCharacterSeat(bearer.objectId), spaceId: placeOf(bearer.objectId) }
          : players.find((one) => one.personaId === bearer.personaId);
      if (player)
        evidence.push({
          ...personOf(player),
          is: "acted",
          act: type === "lift.set-down" ? "drop" : "lift",
          thing: objectId,
          eventId,
          ...(player.spaceId && { space: player.spaceId }),
        });
    }
  }
  return evidence;
}
