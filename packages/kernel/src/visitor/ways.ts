// package-export: *

import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { borneBy, personaHolder, type WorldState } from "@clockgrove/domain";
import { crossingHelpDenial } from "../together.js";
import { visitorBodySenses } from "./body-senses.js";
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
import { type VisitorObserver, type VisitorSenses, type VisitorTransition } from "./knowledge.js";
import { visitorDark } from "./light.js";
import type { CarryingMap } from "./loads.js";
import { type Possession, visitorInventory } from "./possessions.js";
import { holdView } from "./reach.js";
import {
  entryDenial,
  notJoined,
  remembersVisitorExit,
  unknownSpace,
  type VisitorRefusal,
} from "./rooms.js";

export function fasteningSense(policy: CarryingMap, lit: boolean) {
  const senses = visitorBodySenses(policy);
  if (lit && senses.includes("sight")) return "sight";
  return senses.includes("touch") ? "touch" : undefined;
}

/** In darkness the menu can offer a try, but cannot report what holds or which side it is on. */
export function fasteningAttempts(
  policy: CarryingMap,
  lit: boolean,
  hold: FasteningHold | undefined,
): readonly ("fasten" | "unfasten" | "force")[] {
  const sense = fasteningSense(policy, lit);
  if (!sense) return [];
  if (sense === "touch") return policy.fastenings?.length ? ["fasten", "unfasten", "force"] : [];
  if (!hold) return [];
  const kinds: ("fasten" | "unfasten" | "force")[] = [];
  if (hold.condition === "open") kinds.push("fasten");
  if (hold.condition === "fastened") kinds.push("unfasten");
  if (hold.condition === "fastened" || hold.far.length) kinds.push("force");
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
  visitor: Omit<Walker, "senses"> & { senses?: VisitorSenses | undefined },
  lit = !visitorDark(policy, anchor, visitor.state, visitor.senses),
) {
  const sensing = fasteningSense(policy, lit);
  const hold = livingDoor(policy, visitor.state, anchor, exit);
  if (!sensing || !hold || !holdsFast(hold)) return "That way is held shut.";
  const { fastening, condition, inside, own, far } = hold;
  const keys = new Set<string>(visitorInventory(visitor.possessions ?? [], visitor.personaId));
  const carries = (id: string) => keys.has(id) && !visitor.state.elements?.things[id]?.ash;
  const { facts } = far.length ? withDamage(policy, visitor.state) : policy;
  const name =
    own.length && sensing === "sight"
      ? holdView(
          policy,
          { state: visitor.state, possessions: visitor.possessions ?? [] },
          { ...visitor, spaceId: anchor },
        ).name
      : () => "something";
  const words = refusalWords({
    ...(fastening && { fastening }),
    fastened: condition === "fastened",
    subject: "the way " + exit,
    braces: [...own.map((b) => ({ name: name(b.objectId) })), ...far.map(() => ({}))],
    attempt: { inside, carries },
    sensing,
    push: push(facts, false),
    holds: fasteningResistance(hold, facts ?? []),
  });
  return condition === "fastened" && fastening && carriedKey(fastening, carries)
    ? words + " Something you carry might fit the keyhole."
    : words;
}

/** A way may need a door opened or a particular thing in the walker's own hands. */
export function meetsExitRequirement(
  state: WorldState,
  inventory: readonly string[],
  burning: readonly string[],
  requirement: NonNullable<CarryingMap["spaces"][number]["exits"][number]["requires"]>,
) {
  const { entityId, state: needed } = requirement;
  return needed === "opened"
    ? !!state.entities.find(({ objectId }) => objectId === entityId)?.useCondition?.opened
    : inventory.includes(entityId) && (needed === "held" || burning.includes(entityId));
}

/** Resolve an authorized action against the latest anchor. Resuming emits no transition. */
export function decideVisitorAction(
  policy: CarryingMap,
  anchor: SpaceId | null,
  action:
    | { readonly kind: "join" }
    | { readonly kind: "leave" }
    | { readonly kind: "move"; readonly exit: string },
  visitor?: Walker,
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
  const dark = visitorDark(policy, anchor, visitor?.state, visitor?.senses);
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
) {
  const exit = policy.spaces
    .find(({ id }) => id === moved.fromSpaceId)
    ?.exits.find(({ name }) => name === moved.exit);
  if (!exit) return;
  if (
    exit.way?.emptyHanded &&
    (inventory.length || borneBy(state, personaHolder(personaId), moved.fromSpaceId))
  )
    return { code: "state-condition", reason: "You must carry nothing to go that way." };
  const denied = crossingHelpDenial(state, moved.fromSpaceId, exit, personaHolder(personaId));
  if (denied) return denied;
  if (exit.requires && !meetsExitRequirement(state, inventory, senses.burning, exit.requires))
    return { code: "state-condition", reason: exit.requires.reason };
  return undefined;
}
