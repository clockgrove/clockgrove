import type { ObjectId } from "@clockgrove/contracts";
import { orderCarriedBy, taskBodies, type WorldEntity, type WorldState } from "@clockgrove/domain";
import { bodyKind, bodyOf, type CarryingMap, capital, thingName } from "./loads.js";
import type { VisitorMap } from "./map.js";
import type { MobilityState, Visitor } from "./possessions.js";
import { visitorTargetDenial } from "./reach.js";
import { visitorItemById } from "./things.js";

type Exit = VisitorMap["spaces"][number]["exits"][number];

/** Someone rather than something: a character or an animal, alive and in the world. */
export function isCharacter(entity: WorldEntity): boolean {
  return (
    Boolean(entity.needs || entity.conversationMode) &&
    (!entity.lifecycle || entity.lifecycle.status === "active")
  );
}

/** The pack's name for someone, as it begins a sentence. */
export const personName = (policy: VisitorMap, id: string) => capital(thingName(policy, id));

/** What the pack says of how a character answers visitors. */
export const mannerOf = (policy: VisitorMap, id: string) => visitorItemById(policy, id)?.manner;

/** Whether `ids` names the thing itself or its kind. */
export const namesThing = (ids: readonly string[], thing: WorldEntity) =>
  ids.includes(thing.objectId) || ids.includes(bodyKind(thing));

/** What a character holds, in stable identity order. */
export function heldByCharacter(possessions: MobilityState["possessions"], id: ObjectId) {
  return possessions
    .flatMap(({ objectId, holder }) =>
      holder.kind === "character" && holder.objectId === id ? [objectId] : [],
    )
    .sort();
}

/** Why someone who promised to go somewhere, or was sent, or is led by them, takes on nothing else first. */
export function promisedDenial(
  policy: VisitorMap,
  state: WorldState,
  id: ObjectId,
  /** What to call them, when the visitor has not found them. */
  who = personName(policy, id),
) {
  if (orderCarriedBy(state, id))
    return `${who} is on an errand for someone, and will do nothing else first.`;
  for (const promise of state.promises ?? []) {
    if (!promise.task) continue;
    if (promise.promisorId === id)
      return `${who} has promised to go somewhere, and will do nothing else first.`;
    if (taskBodies(promise, state.entities).includes(id))
      return `${who} is on the lead of someone about to go somewhere.`;
  }
  return undefined;
}

/** A character's own reason not to take `thing`, or undefined when it takes it. */
export function giftDenial(
  policy: VisitorMap,
  state: WorldState,
  character: WorldEntity,
  thing: WorldEntity,
): string | undefined {
  const wants = mannerOf(policy, character.objectId)?.wants;
  if (wants && !namesThing(wants, thing))
    return `${personName(policy, character.objectId)} does not want ${thingName(policy, thing.objectId)}.`;
  return promisedDenial(policy, state, character.objectId);
}

/** The characters here on a lead that is among `held`, in the state's order. */
export function onLead(state: WorldState, spaceId: string, held: readonly string[]) {
  return state.entities.filter(
    (entity) =>
      entity.useCondition?.lead !== undefined &&
      held.includes(entity.useCondition.lead) &&
      entity.spaceId === spaceId &&
      isCharacter(entity),
  );
}

/** Whether the pack's mobility keeps someone in their room: a ceiling, or a denial naming them. */
export function staysInRoom({ mobility }: VisitorMap, body: WorldEntity) {
  const denied = mobility?.bindings.some(
    ({ scopeType, scopeId, rules }) =>
      rules.crossSpace === "deny" &&
      ((scopeType === "object" && scopeId === body.objectId) ||
        (scopeType === "archetype" && scopeId === bodyKind(body))),
  );
  if (denied) return true;
  const profile = mobility?.archetypes.find(({ id }) => id === bodyKind(body));
  return profile !== undefined && profile.mobility !== "world";
}

/** Why a body cannot climb `exit`, from the hands its kind has; undefined when it can take it. */
export function climbDenial(
  policy: CarryingMap,
  body: WorldEntity,
  exit: Exit,
  who = personName(policy, body.objectId),
) {
  if (!exit.way?.climb || bodyOf(policy, bodyKind(body)).hands > 0) return undefined;
  return `${who} has no hands to climb ${exit.name} with.`;
}

/** Decision: who rests, or looks for food or water, goes five world minutes later. */
export const LATER_MS = 300_000n;

/** What a character is about that it finishes before it goes anywhere. */
export function busyWith({ movement, selectedAction }: WorldEntity): string | undefined {
  if (movement?.status === "active") return "walking somewhere";
  switch (selectedAction?.kind) {
    case "rest":
      return "resting";
    case "seek-food":
      return "looking for food";
    case "seek-water":
      return "looking for water";
    default:
      return undefined;
  }
}

/** The character or animal `characterId` names, where the visitor stands and can tell them. */
export function characterHere(
  policy: VisitorMap,
  state: WorldState,
  { personaId, spaceId, senses }: Pick<Visitor, "personaId" | "spaceId" | "senses">,
  characterId: ObjectId,
) {
  const unseen = visitorTargetDenial(
    policy,
    state,
    spaceId,
    characterId,
    senses && { personaId, senses },
  );
  if (unseen) return unseen;
  const character = state.entities.find(({ objectId }) => objectId === characterId);
  return character?.spaceId === spaceId &&
    visitorItemById(policy, characterId) &&
    isCharacter(character)
    ? ({ ok: true, character } as const)
    : ({
        ok: false,
        code: "target-unreachable",
        reason: "Choose a character or an animal here.",
      } as const);
}
