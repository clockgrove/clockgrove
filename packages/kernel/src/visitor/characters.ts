import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  isCharacter,
  orderCarriedBy,
  pendingTaskOf,
  type WorldEntity,
  type WorldState,
  waitingToReturn,
  withContents,
} from "@clockgrove/domain";
import { isAsh } from "./ash.js";
import { passageHeld } from "./fastenings.js";
import type { VisitorSenses } from "./knowledge.js";
import { bodyKind, bodyOf, type CarryingMap, capital, thingName, wayDenial } from "./loads.js";
import type { VisitorMap } from "./map.js";
import {
  ceilingOf,
  type InstalledMap,
  type MobilityState,
  resolve,
  type Visitor,
} from "./possessions.js";
import { visitorTargetDenial } from "./reach.js";
import { visitorItemById } from "./things.js";
import { exitDenial } from "./ways.js";

type Exit = VisitorMap["spaces"][number]["exits"][number];

/** The pack's name for someone, as it begins a sentence. */
// package-export
export const personName = (policy: VisitorMap, id: string) => capital(thingName(policy, id));

/** What the pack says of how a character answers visitors. */
// package-export
export const mannerOf = (policy: VisitorMap, id: string) => visitorItemById(policy, id)?.manner;

/** Whether `ids` names the thing itself or its kind. */
export const namesThing = (ids: readonly string[], thing: WorldEntity) =>
  ids.includes(thing.objectId) || ids.includes(bodyKind(thing));

/** What a character is about that it finishes before it does anything else. */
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

/** A character as a persona of its own that holds what it holds, for the rules of visitors' hands. */
// package-export
export function actingAs({ state, possessions }: MobilityState, characterId: ObjectId) {
  const self = characterId as string as WorldPersonaId;
  const theirs: MobilityState = {
    state,
    possessions: possessions.map((held) =>
      held.holder.kind === "character" && held.holder.objectId === characterId
        ? { ...held, holder: { kind: "persona", personaId: self } }
        : held,
    ),
  };
  return { self, theirs };
}

export function residentSenses(
  state: WorldState,
  actor: ObjectId,
  personaId: WorldPersonaId,
  burning: VisitorSenses["burning"],
): VisitorSenses {
  const shown = state.entities
    .filter((e) => e.carriage?.residents?.includes(actor))
    .map((e) => e.objectId);
  return {
    burning,
    crossings: [],
    shown,
    discoveries: shown.map((objectId) => ({ kind: "discovered", objectId, personaId })),
  };
}

/** What a character holds, in stable identity order. */
// package-export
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
  if (waitingToReturn(state, id))
    return `${who} is holding something for someone. Ask again when they are free.`;
  if (orderCarriedBy(state, id))
    return `${who} is on an errand for someone, and will do nothing else first.`;
  const promise = pendingTaskOf(state, id);
  if (promise === undefined) return undefined;
  return promise.promisorId === id
    ? `${who} has promised to go somewhere, and will do nothing else first.`
    : `${who} is on the lead of someone about to go somewhere.`;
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
      !isAsh(state, entity.useCondition.lead) &&
      held.includes(entity.useCondition.lead) &&
      entity.spaceId === spaceId &&
      isCharacter(entity),
  );
}

/** Whether the pack's mobility keeps someone in their room: a ceiling, or a denial naming them. */
export function staysInRoom(policy: VisitorMap, body: WorldEntity) {
  const denied = policy.mobility?.bindings.some(
    ({ scopeType, scopeId, rules }) =>
      rules.crossSpace === "deny" &&
      ((scopeType === "object" && scopeId === body.objectId) ||
        (scopeType === "archetype" && scopeId === bodyKind(body))),
  );
  if (denied) return true;
  return ceilingOf(policy, body.archetypeId, "world") !== "world";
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
// package-export
export const LATER_MS = 300_000n;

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

/**
 * Whether the pack's mobility lets a character take `things` to `to`: every binding on them and on
 * the rooms, and each one's ceiling, as when a visitor carries them. A pack without it says nothing.
 */
function mayTake(
  policy: InstalledMap,
  character: WorldEntity,
  things: readonly WorldEntity[],
  to: SpaceId,
  resident: boolean,
) {
  if (!policy.mobility || things.length === 0) return true;
  // Only objects the pack shows visitors default to fixed. Unlisted hidden contents go along.
  const held = things.some(({ objectId, containment, archetypeId }) => {
    const ceiling = ceilingOf(policy, archetypeId, null);
    if (ceiling !== null) return ceiling !== "world";
    return containment?.kind === "object" && visitorItemById(policy, objectId) !== undefined;
  });
  if (held) return false;
  const { objectId, spaceId } = character;
  const bearer = { resident, spaceId, personaId: objectId as string as WorldPersonaId, roles: [] };
  return resolve(policy, bearer, { kind: "crossSpace", spaceId: to }, things).denial === null;
}

/**
 * The passage and party when a character's own rule sends it to `to`: what it holds, and whoever
 * it leads with what they hold. Undefined when one of them stays in the room or cannot take any way
 * there, or something with them may not leave, as when a visitor leads or asks them. An operator who
 * sends them to another place (`sent`) needs no way that leads there.
 */
// package-export
export function residentJourney(
  policy: InstalledMap,
  { state, possessions }: MobilityState,
  character: WorldEntity,
  to: SpaceId,
  sent = false,
  namedExit?: string,
): { readonly along: readonly ObjectId[]; readonly residentExit?: string } | undefined {
  const from = character.spaceId;
  const held = heldByCharacter(possessions, character.objectId);
  const led = onLead(state, from, held);
  const walkers = [character, ...led].map((body) => {
    const own = body === character ? held : heldByCharacter(possessions, body.objectId);
    const inside = state.entities.filter(
      ({ containment }) => containment?.containerId === body.objectId,
    );
    return { body, own, cargo: [...inside.map(({ objectId }) => objectId), ...own] };
  });
  if (walkers.some(({ body }) => staysInRoom(policy, body))) return undefined;
  const all = walkers.flatMap(({ cargo }) => cargo);
  const crossing = withContents(state.entities, all);
  // A loose thing sent is itself what crosses, under every rule that what is carried is.
  const loose = sent && !isCharacter(character);
  const things = state.entities.filter(
    (entity) => crossing.has(entity.objectId) || (loose && entity === character),
  );
  if (!mayTake(policy, character, things, to, namedExit !== undefined)) return undefined;
  const way = sent
    ? undefined
    : residentWay(policy, state, character, to, walkers, { namedExit, all });
  if (!sent && !way) return undefined;
  return {
    along: [...held, ...walkers.slice(1).flatMap(({ body, own }) => [body.objectId, ...own])],
    ...(way && { residentExit: way.name }),
  };
}

/** The cargo alone for callers that do not record the walk. */
// package-export
export function goingAlong(...args: Parameters<typeof residentJourney>) {
  return residentJourney(...args)?.along;
}

/** Destination-only walks take the first passage usable by the whole party. */
export function residentWay(
  policy: CarryingMap,
  state: WorldState,
  character: WorldEntity,
  to: SpaceId,
  walkers: readonly { body: WorldEntity; own: readonly ObjectId[]; cargo: readonly ObjectId[] }[],
  {
    namedExit,
    arriving,
    all,
  }: {
    namedExit?: string | undefined;
    arriving?: boolean;
    all?: readonly ObjectId[];
  },
) {
  const from = character.spaceId;
  const leader = walkers[0];
  if (!leader) return undefined;
  // The lead holder supplies the required item. Empty hands count everything crossing.
  const takes = (exit: Exit) =>
    !exitDenial(state, from, exit, exit.way?.emptyHanded ? (all ?? leader.cargo) : leader.own) &&
    walkers.every(({ body, cargo }) => {
      if (climbDenial(policy, body, exit)) return false;
      if (!policy.carrying) return true;
      // They bear it already, so only the way is judged, with all that crosses it at once.
      const bearer = { ...bodyOf(policy, bodyKind(body)), hands: Number.POSITIVE_INFINITY };
      return !wayDenial(policy, state, bearer, cargo, exit, { from, to }, () => false, [], all);
    });
  const exits = policy.spaces.find(({ id }) => id === from)?.exits ?? [];
  return exits.find(
    (exit) =>
      (namedExit === undefined || exit.name === namedExit) &&
      exit.to === to &&
      (arriving || !passageHeld(policy, state, from, exit.name)) &&
      takes(exit),
  );
}
