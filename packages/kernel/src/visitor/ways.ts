// package-export: *

import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { borneBy, type Holder, personaHolder, type WorldState } from "@clockgrove/domain";
import { crossingHelpDenial, wayHelpDenial } from "../together.js";
import { burnedReason, isAsh } from "./ash.js";
import { visitorsOf } from "./bodies.js";
import { sightInLight, visitorBodySenses } from "./body-senses.js";
import { withDamage } from "./damage-matter.js";
import {
  carriedKey,
  type FasteningHold,
  fasteningResistance,
  holdsFast,
  livingDoor,
  passageHeld,
  push,
  refusalWords,
} from "./fastenings.js";
import { emptyVisitorSenses, type VisitorObserver, type VisitorTransition } from "./knowledge.js";
import { visitorDark } from "./light.js";
import { type CarryingMap, visitorFact, visitorFactRecord } from "./loads.js";
import { otherBuild } from "./player-profile.js";
import { carriesUsable, type Possession } from "./possessions.js";
import { holdView } from "./reach.js";
import {
  entryDenial,
  notJoined,
  remembersVisitorExit,
  unknownSpace,
  type VisitorRefusal,
} from "./rooms.js";

export function fasteningSense(policy: CarryingMap, lit: boolean) {
  if (sightInLight(policy, lit).visible) return "sight";
  return visitorBodySenses(policy).includes("touch") ? "touch" : undefined;
}

/** In darkness the menu can offer a try, but cannot report what holds or which side it is on. */
export function fasteningAttempts(
  policy: CarryingMap,
  lit: boolean,
  hold: FasteningHold | undefined,
  prying = false,
): readonly ("fasten" | "unfasten" | "force")[] {
  const sense = fasteningSense(policy, lit);
  if (!sense) return [];
  if (sense === "touch") return policy.fastenings?.length ? ["fasten", "unfasten", "force"] : [];
  if (!hold) return [];
  const kinds: ("fasten" | "unfasten" | "force")[] = [];
  if (hold.condition === "open") kinds.push("fasten");
  if (hold.condition === "fastened") kinds.push("unfasten");
  if ((prying || !hold.own.length) && holdsFast(hold)) kinds.push("force");
  return kinds;
}

type Walker = VisitorObserver & {
  readonly state: WorldState;
  readonly possessions?: readonly Possession[];
};

export function heldWords(
  policy: CarryingMap,
  anchor: SpaceId,
  exit: string,
  visitor: Walker,
  lit = !visitorDark(policy, anchor, visitor.state, visitor.senses),
) {
  const sensing = fasteningSense(policy, lit);
  const hold = livingDoor(policy, visitor.state, anchor, exit);
  if (!sensing || !hold || !holdsFast(hold)) return "That way is held shut.";
  const { fastening, condition, inside, own, far } = hold;
  const current = { state: visitor.state, possessions: visitor.possessions ?? [] };
  const carries = carriesUsable(current, visitor.personaId);
  const { facts } = far.length ? withDamage(policy, visitor.state) : policy;
  const name =
    own.length && sensing === "sight"
      ? holdView(policy, current, { ...visitor, spaceId: anchor }).name
      : () => "Something";
  const words = refusalWords({
    ...(fastening && { fastening }),
    fastened: condition === "fastened",
    subject: "the way " + exit,
    braces: [...own.map((b) => ({ name: name(b.objectId, true) })), ...far.map(() => ({}))],
    attempt: { inside, carries },
    sensing,
    push: push(facts, false),
    holds: fasteningResistance(hold, facts ?? []),
  });
  return condition === "fastened" && fastening && carriedKey(fastening, carries)
    ? words + " Something you carry might fit the keyhole."
    : words;
}

/** A known exit stays visible. Only suppress an offer for a loss the walker can perceive. */
export function burnedExitRequirements(
  state: WorldState,
  ways: CarryingMap["spaces"][number]["exits"],
  perceived: readonly { readonly objectId: string }[],
) {
  const blocked = new Set<string>();
  if (!state.elements || !ways.some((way) => way.requires)) return blocked;
  const known = new Set(perceived.map((thing) => thing.objectId));
  for (const { name, requires } of ways)
    if (requires && known.has(requires.entityId) && isAsh(state, requires.entityId))
      blocked.add(name);
  return blocked;
}

/** A way may need a door opened or a particular thing in the walker's own hands. */
export function meetsExitRequirement(
  state: WorldState,
  inventory: readonly string[],
  burning: readonly string[],
  requirement: NonNullable<CarryingMap["spaces"][number]["exits"][number]["requires"]>,
) {
  const { entityId, state: needed } = requirement;
  if (isAsh(state, entityId)) return false;
  return needed === "opened"
    ? !!state.entities.find(({ objectId }) => objectId === entityId)?.useCondition?.opened
    : inventory.includes(entityId) && (needed === "held" || burning.includes(entityId));
}

/** An examination needs the door even when it stands outside the observer's room. */
export function wayDoor(exit: CarryingMap["spaces"][number]["exits"][number]) {
  return exit.requires?.state === "opened" ? exit.requires : undefined;
}

/** Only a physical closure obscures the view. A requirement to carry something does not. */
export function wayShut(
  policy: CarryingMap,
  state: WorldState,
  spaceId: SpaceId,
  exit: CarryingMap["spaces"][number]["exits"][number],
) {
  const hold = livingDoor(policy, state, spaceId, exit.name);
  const door = wayDoor(exit);
  return (
    (hold !== undefined && holdsFast(hold)) ||
    (door !== undefined && !meetsExitRequirement(state, [], [], door))
  );
}

/** Resolve an authorized action against the latest anchor. Resuming emits no transition. */
export function decideVisitorAction(
  policy: CarryingMap,
  anchor: SpaceId | null,
  action:
    | { readonly kind: "join" }
    | { readonly kind: "leave" }
    | { readonly kind: "move"; readonly exit: string },
  walker: Walker | "map-only",
  /** Only a matching invitation can guide its helper to an unseen way. */
  reply?: string,
):
  | VisitorRefusal
  | {
      readonly ok: true;
      readonly spaceId: SpaceId;
      readonly transition: VisitorTransition | null;
    } {
  if (anchor === null) {
    if (action.kind !== "join") return notJoined;
    const spaceId = decodeOpaqueId(policy.entrySpaceId, "SpaceId");
    return { ok: true, spaceId, transition: { kind: "joined", spaceId } };
  }
  if (action.kind === "leave")
    return { ok: true, spaceId: anchor, transition: { kind: "left", spaceId: anchor } };
  const current = policy.spaces.find(({ id }) => id === anchor);
  if (!current) return unknownSpace;
  if (action.kind === "join") {
    if (current.denyEntry !== undefined) return entryDenial(current.denyEntry);
    return { ok: true, spaceId: anchor, transition: null };
  }
  const exit = current.exits.find(({ name }) => name === action.exit);
  const visitor = walker === "map-only" ? undefined : walker;
  const dark = visitorDark(policy, anchor, visitor?.state, visitor?.senses ?? emptyVisitorSenses);
  if (
    dark &&
    !(
      reply &&
      visitor?.state.waySupport?.some(
        (one) =>
          !one.agreed &&
          one.reply === reply &&
          one.spaceId === anchor &&
          one.exit === action.exit &&
          one.helper.kind === "persona" &&
          one.helper.personaId === visitor.personaId,
      )
    ) &&
    !exit?.lit &&
    !(visitor && exit && remembersVisitorExit(policy, visitor, current, exit))
  )
    return { ok: false, code: "too-dark", reason: "It is too dark to find that way." };
  if (!exit) return { ok: false, code: "no-exit", reason: "There is no such exit here." };
  if (visitor && passageHeld(policy, visitor.state, anchor, exit.name))
    return {
      ok: false,
      code: "fastened",
      reason: heldWords(policy, anchor, exit.name, visitor, !dark),
    };
  const destination = policy.spaces.find(({ id }) => id === exit.to);
  if (!destination) return unknownSpace;
  if (destination.denyEntry !== undefined) return entryDenial(destination.denyEntry);
  const spaceId = decodeOpaqueId(destination.id, "SpaceId");
  return {
    ok: true,
    spaceId,
    transition: { kind: "moved", fromSpaceId: anchor, exit: exit.name, spaceId },
  };
}

/** Conditions on a known passage, in the order the walker encounters them. */
export function moveDenial(
  { policy, state, personaId, senses }: Walker & { readonly policy: CarryingMap },
  moved: Extract<VisitorTransition, { kind: "moved" }>,
  inventory: readonly string[],
  person: Holder = personaHolder(personaId),
) {
  const exit = policy.spaces
    .find(({ id }) => id === moved.fromSpaceId)
    ?.exits.find(({ name }) => name === moved.exit);
  if (!exit) return;
  return exitDenial(state, moved.fromSpaceId, exit, inventory, {
    person,
    policy,
    burning: senses.burning,
  });
}

/** Judge one walker's own hands and support. Unattended routes cannot count on a helper. */
export function exitDenial(
  state: WorldState,
  from: string,
  exit: CarryingMap["spaces"][number]["exits"][number],
  inventory: readonly string[],
  walker?: {
    readonly person: Holder;
    readonly policy?: CarryingMap;
    readonly crossing?: readonly Holder[];
    readonly burning?: readonly string[];
    readonly who?: string;
  },
) {
  const who = walker?.who;
  if (
    exit.way?.emptyHanded &&
    (inventory.length || (walker && borneBy(state, walker.person, from)))
  )
    return {
      code: "state-condition",
      reason: `${who ?? "You"} must carry nothing to go that way.`,
    };
  const map = walker?.person.kind === "persona" ? walker.policy : undefined;
  const long = map && visitorFact(map, "visitor", "reach") === "long";
  const denied = walker
    ? crossingHelpDenial(state, from, exit, walker.person, walker.crossing, long)
    : wayHelpDenial(exit);
  if (denied) {
    if (!who) {
      if (
        denied.code === "out-of-reach" &&
        map &&
        otherBuild(map, (candidate) => {
          const reach = visitorFactRecord(candidate, "visitor", "reach");
          return reach?.value === "long" && !reach.secret;
        })
      )
        return {
          ...denied,
          reason: denied.reason + " Someone with long reach could reach it alone.",
        };
      return denied;
    }
    const reason =
      denied.code === "out-of-reach"
        ? `${who} needs a leg up to take ${exit.name}.`
        : `${who} needs someone to steady ${exit.name}.`;
    return { code: denied.code, reason };
  }
  if (
    exit.requires &&
    !meetsExitRequirement(
      state,
      inventory,
      walker?.burning ?? visitorsOf(state).burning(),
      exit.requires,
    )
  )
    return {
      code: "state-condition",
      reason:
        inventory.includes(exit.requires.entityId) && isAsh(state, exit.requires.entityId)
          ? burnedReason
          : who
            ? `${who} cannot take ${exit.name}. ${exit.requires.reason}`
            : exit.requires.reason,
    };
  return undefined;
}
