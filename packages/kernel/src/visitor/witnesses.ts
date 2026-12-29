// package-export: *

import type {
  JournaledSource,
  ObjectId,
  PrincipalId,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import {
  findEntity,
  type Holder,
  isAllowed,
  isCharacter,
  type OwnershipPolicy,
  observerCandidates,
  ownerOf,
  type VisitorIdentity,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { thingsInside } from "../cognition/deeds.js";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { declaredActors } from "../perception/declarations.js";
import {
  type DetailLevel,
  PERCEPTION_EVENT_VERSION,
  resolveDelivery,
  resolveResidentSpeechAudience,
  resolveVisitorSpeechAudience,
  visitorSight,
} from "../perception/resolver.js";
import { screenedByCover } from "../world/pursuit.js";
import { sensesOf, visitorsOf } from "./bodies.js";
import type { VisitorSenses } from "./knowledge.js";
import { visitorDark } from "./light.js";
import { bodyKind, type CarryingMap, visitorFact } from "./loads.js";
import { containerOpen } from "./possessions.js";

/** Cover belongs to the acting body. A deed may change the light it is seen by. */
export function visitorActHidden(
  state: WorldState,
  spaceId: SpaceId,
  visitor: VisitorIdentity | undefined,
  map: CarryingMap,
  senses: VisitorSenses,
  lightState = state,
) {
  return (
    visitorDark(map, spaceId, lightState, senses) ||
    (visitor !== undefined &&
      screenedByCover(state, spaceId, visitorsOf(state).body(visitor)?.coverId))
  );
}

/** The living characters who see a visitor look closely at something or make a failed attempt. */
export function examiningWitnesses(
  state: WorldState,
  spaceId: SpaceId,
  personaId: WorldPersonaId,
  hidden: boolean,
  perceivers: WorldPerceptionPolicy | undefined,
  map?: CarryingMap,
): readonly string[] {
  if (hidden) return [];
  // Every living character there, those with needs alone included.
  const here = state.entities
    .filter(
      (entity) =>
        entity.spaceId === spaceId &&
        isCharacter(entity) &&
        (!map || residentUses(map, entity, "sight")),
    )
    .map(({ objectId }): string => objectId)
    .sort();
  if (!perceivers) return here;
  const declared = declaredActors(perceivers);
  const seen = resolveVisitorSpeechAudience(state, spaceId, personaId, "sight", perceivers.policy);
  return here.filter((id) => declared.has(id) && seen.has(id));
}

export function residentUses(
  map: Pick<CarryingMap, "spaces" | "facts">,
  actor: WorldEntity,
  sense: "sight" | "hearing" | "touch",
) {
  const senses = visitorFact(map, bodyKind(actor), "senses");
  return !Array.isArray(senses) || senses.includes(sense);
}

export interface BodyLimits {
  readonly withoutSight?: readonly string[];
  readonly withoutHearing?: readonly string[];
}

/** Body facts belong to the installed pack. Keep exceptions with the act for recovery. */
export function bodyLimits(map: CarryingMap, state: WorldState): BodyLimits {
  if (!map.facts?.length) return {};
  const withoutSight: string[] = [],
    withoutHearing: string[] = [];
  for (const actor of state.entities) {
    if (!actor.conversationMode && !actor.needs) continue;
    if (!residentUses(map, actor, "sight")) withoutSight.push(actor.objectId);
    if (!residentUses(map, actor, "hearing")) withoutHearing.push(actor.objectId);
  }
  return {
    ...(withoutSight.length && { withoutSight }),
    ...(withoutHearing.length && { withoutHearing }),
  };
}

type ActingVisitor = VisitorIdentity & { policy: CarryingMap; senses?: VisitorSenses };

/** Resolve who recognises the visitor at the room origin, and who hears a local sound. */
export function visitorAudience(
  state: WorldState,
  spaceId: SpaceId,
  visitor: ActingVisitor,
  perception?: WorldPerceptionPolicy,
  targetId?: string,
) {
  return handlingAudience(
    state,
    spaceId,
    visitor.policy,
    visitor.senses ?? sensesOf(visitorsOf(state), visitor),
    perception,
    targetId,
    visitor,
  );
}

/** A physical placement can be visible even when no visitor was identified. */
export function handlingAudience(
  state: WorldState,
  spaceId: SpaceId,
  map: CarryingMap,
  senses: VisitorSenses,
  perception: WorldPerceptionPolicy | undefined,
  targetId: string | undefined,
  visitor?: VisitorIdentity,
  residentId?: ObjectId,
) {
  const visible = !visitorActHidden(state, spaceId, visitor, map, senses);
  const eyes =
    visible && visitor && perception
      ? visitorSight(state, spaceId, visitor.personaId, perception.policy)
      : undefined;
  const ears =
    !targetId && visitor && perception
      ? resolveVisitorSpeechAudience(state, spaceId, visitor.personaId, "sound", perception.policy)
      : undefined;
  const declared = perception && declaredActors(perception);
  let target: Map<string, DetailLevel> | undefined;
  if (visible && perception && targetId) {
    const event = {
      version: PERCEPTION_EVENT_VERSION,
      type: "visitor.mobility",
      eventId: "visitor.mobility",
      modality: "sight",
      sourceRevision: state.revision,
      spaceId,
      actorId: residentId ?? null,
      targetId,
      regionIds: [],
    };
    const delivery = resolveDelivery(event, state, perception.policy);
    target = new Map(
      delivery.ok ? delivery.value.perceptions.map((one) => [one.observerId, one.detailLevel]) : [],
    );
  }
  const reduced: ObjectId[] = [];
  const seen: ObjectId[] = [],
    heard: ObjectId[] = [];
  // An installed resolver has already selected by distance. Inspect bodies only
  // for possible observers, including a listener who could not see the speaker.
  const candidates =
    perception && visitor
      ? new Set([...(eyes?.keys() ?? []), ...(ears ?? [])])
      : observerCandidates(state.entities, { room: spaceId });
  for (const key of candidates) {
    const actor = findEntity(state.entities, key);
    if (!actor) continue;
    const id = actor.objectId;
    if (
      actor.spaceId !== spaceId ||
      (!actor.conversationMode &&
        !(
          actor.needs &&
          (targetId || map.residentDecisions?.some((point) => point.actorId === id))
        )) ||
      (actor.lifecycle && actor.lifecycle.status !== "active") ||
      (declared && !declared.has(id))
    )
      continue;
    if (
      visible &&
      (!eyes || eyes.has(id)) &&
      (!target || target.has(id)) &&
      residentUses(map, actor, "sight")
    ) {
      if (eyes?.get(id) === "reduced" || target?.get(id) === "reduced") reduced.push(id);
      else seen.push(id);
    }
    if (!targetId && (!ears || ears.has(id)) && residentUses(map, actor, "hearing")) heard.push(id);
  }
  return { seen: seen.sort(), heard: heard.sort(), reduced: reduced.sort() };
}

/** Only a watching owner can stop the taking, including visible contents of a load. */
export function guardedTaking(
  state: WorldState,
  map: CarryingMap,
  ownership: OwnershipPolicy | undefined,
  guardsFor: ((owners: readonly string[]) => ReadonlySet<string>) | undefined,
  perception: WorldPerceptionPolicy | undefined,
  spaceId: SpaceId,
  senses: VisitorSenses,
  objectId: string,
  taker:
    | { visitor: VisitorIdentity; residentId?: ObjectId | undefined }
    | { residentId: ObjectId; visitor?: never },
) {
  if (!guardsFor || !perception?.deeds?.encounters?.includes("guard")) return false;
  const { visitor, residentId } = taker;
  const doers: Holder[] = [];
  if (visitor) doers.push({ kind: "persona", personaId: visitor.personaId });
  if (residentId) doers.push({ kind: "character", objectId: residentId });
  const { seen, reduced } = handlingAudience(
    state,
    spaceId,
    map,
    senses,
    perception,
    objectId,
    residentId ? undefined : visitor,
    residentId,
  );
  const inside = thingsInside(state, objectId, (container) =>
    containerOpen(map.mobility, container),
  );
  const owners = new Set<string>();
  for (const id of [objectId, ...inside]) {
    const found = ownerOf(state, ownership, id);
    if (found?.owner?.kind !== "character") continue;
    const owner = found.owner.objectId;
    if (
      owner !== residentId &&
      (seen.includes(owner) || reduced.includes(owner)) &&
      !doers.every((who) => isAllowed(found, who))
    )
      owners.add(owner);
  }
  if (!owners.size) return false;
  const guards = guardsFor([...owners]);
  return [...owners].some((owner) => guards.has(owner));
}

/** Active local characters, before resolving any particular sense. */
export function visitorWitnesses(state: WorldState, spaceId: SpaceId, fromSpaceId?: SpaceId) {
  const arrivals: string[] = [];
  const departures: string[] = [];
  for (const actor of state.entities) {
    if (!actor.conversationMode || (actor.lifecycle && actor.lifecycle.status !== "active"))
      continue;
    if (actor.spaceId === spaceId) arrivals.push(actor.objectId);
    if (fromSpaceId && actor.spaceId === fromSpaceId) departures.push(actor.objectId);
  }
  return { arrivals: arrivals.sort(), departures: departures.sort() };
}

export interface Speech {
  readonly kind: "say" | "emote" | "whisper";
  readonly text: string;
  readonly recipientPersonaId?: WorldPersonaId;
  readonly recipientActorId?: ObjectId;
  /** The resident who says it, answering the visitor whose command this is. */
  readonly speakerActorId?: ObjectId;
  /** How the resident said, in these words, that they know what they say. */
  readonly sources?: readonly JournaledSource[];
}

export interface VisitorSpeech extends Speech {
  readonly recipientPrincipalId?: PrincipalId;
  readonly recipientWorldMembershipId?: WorldMembershipId;
  readonly spaceId: SpaceId;
  readonly witnesses: readonly string[];
  /** A character whisper's recipient that the installed policy kept from hearing it in full. */
  readonly recipientUnheard?: true;
}

/** Who in the space hears or sees `speech`; a game's ending is told as words said there are. */
export function witnessedSpeech(
  speech: Speech,
  spaceId: SpaceId,
  state: WorldState,
  speaker: WorldPersonaId,
  policy: WorldPerceptionPolicy | undefined,
  visitor?: ActingVisitor,
): VisitorSpeech {
  const { recipientActorId, speakerActorId } = speech;
  if (speech.kind === "whisper" && recipientActorId === undefined)
    return { ...speech, spaceId, witnesses: [] };
  if (visitor && !speakerActorId) {
    const { seen, heard } = visitorAudience(state, spaceId, visitor, policy);
    const witnesses = speech.kind === "say" ? heard : seen;
    if (!recipientActorId) return { ...speech, spaceId, witnesses };
    // Direct recipients need hearing even when they do not see the gesture.
    const hears = heard.includes(recipientActorId);
    return {
      ...speech,
      spaceId,
      witnesses: hears ? witnesses.filter((id) => id !== recipientActorId) : witnesses,
      ...(!hears && { recipientUnheard: true }),
    };
  }
  // Onlookers of a whisper to a character see it happen, as they would see an emote.
  // Card plays and game endings have no acting visitor during journal recovery.
  const map = visitor?.policy ?? policy?.liftMap;
  const local = visitorWitnesses(state, spaceId).arrivals.filter((id) => {
    if (id === recipientActorId || id === speakerActorId) return false;
    if (speech.kind !== "say" || !map?.facts?.length) return true;
    const actor = findEntity(state.entities, id);
    return actor && residentUses(map, actor, "hearing");
  });
  if (!policy) return { ...speech, spaceId, witnesses: local };
  const audience =
    speakerActorId === undefined
      ? resolveVisitorSpeechAudience(
          state,
          spaceId,
          speaker,
          speech.kind === "say" ? "sound" : "sight",
          policy.policy,
        )
      : resolveResidentSpeechAudience(state, spaceId, speakerActorId, policy.policy);
  const declared = declaredActors(policy);
  const witnesses = local.filter((id) => declared.has(id) && audience.has(id));
  // A recipient the installed policy keeps from hearing in full (occluded, denied or reduced) catches no
  // words. The journal records that, and the recipient among the witnesses when it sees the whisper.
  if (
    recipientActorId === undefined ||
    resolveVisitorSpeechAudience(state, spaceId, speaker, "sound", policy.policy).has(
      recipientActorId,
    )
  )
    return { ...speech, spaceId, witnesses };
  if (declared.has(recipientActorId) && audience.has(recipientActorId))
    witnesses.push(recipientActorId);
  return { ...speech, spaceId, witnesses: witnesses.sort(), recipientUnheard: true };
}
