import {
  entityIsActive,
  type GameCondition,
  type GamePerson,
  samePerson,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { isAsh, usableCondition, usableResource } from "./ash.js";

import { characterSeat } from "./game-turns.js";

export interface ConditionWorld {
  readonly elements?: WorldState["elements"];
  readonly evidence?: readonly (GamePerson &
    (
      | { is: "sensed"; thing: string }
      | { is: "sensed" | "sound-stopped" | "sound-returned"; sound: string }
      | {
          is: "acted";
          act: string;
          eventId?: string;
          sequence?: string;
          departure?: { eventId: string; sequence: string };
          thing?: string;
          container?: string;
          space?: string;
        }
    ))[];
  readonly time: bigint;
  readonly thing: (id: string) => WorldEntity | undefined;
  /** The visitors in the world, each where they stand. */
  readonly visitors: readonly (GamePerson & { readonly spaceId: string })[];
  /** Hands are a persona's, whoever uses it. */
  readonly holds: (personaId: string, thing: string) => boolean;
}

/** How deep a thing may lie in others and still count as inside; a decision of issue 2173. */
const MAX_NESTING = 16;

export function inside(world: ConditionWorld, thing: string, container: string): boolean {
  let at = world.thing(thing)?.containment?.containerId;
  for (let depth = 0; at !== undefined && depth < MAX_NESTING; depth += 1) {
    if (at === container) return true;
    at = world.thing(at)?.containment?.containerId;
  }
  return false;
}

export function matchingActs(
  condition: { act: string; thing?: string | undefined },
  world: ConditionWorld,
  player: GamePerson,
) {
  return (
    world.evidence?.filter(
      (fact) =>
        fact.is === "acted" &&
        samePerson(player, fact) &&
        fact.act === condition.act &&
        (condition.thing === undefined || condition.thing === fact.thing),
    ) ?? []
  );
}

/** Physical and witnessed conditions need no game seat or scoring history. */
export function physicalCondition(
  condition:
    | Extract<
        GameCondition,
        {
          is:
            | "thing-in"
            | "thing-inside"
            | "thing-state"
            | "player-in"
            | "player-holds"
            | "sensed"
            | "sound-stopped"
            | "sound-returned";
        }
      >
    | { is: "acted"; act: string; thing?: string | undefined }
    | { is: "amount"; thing: string; atLeast?: number | undefined; atMost?: number | undefined }
    | { is: "dropped"; thing: string; space?: string | undefined },
  world: ConditionWorld,
  player: GamePerson,
): boolean {
  const present = (id: string) => {
    if (isAsh(world, id)) return undefined;
    const thing = world.thing(id);
    return thing !== undefined && entityIsActive(thing) ? thing : undefined;
  };
  switch (condition.is) {
    case "thing-in":
      return present(condition.thing)?.spaceId === condition.space;
    case "thing-inside":
      return (
        present(condition.thing) !== undefined &&
        inside(world, condition.thing, condition.container)
      );
    case "thing-state":
      if (condition.state === "burning") return present(condition.thing)?.burning === true;
      return condition.state === "gone"
        ? present(condition.thing) === undefined
        : usableCondition(world, present(condition.thing))?.[condition.state] === true;
    case "amount": {
      const held = usableResource(world, present(condition.thing))?.quantity ?? 0;
      return held >= (condition.atLeast ?? 0) && held <= (condition.atMost ?? held);
    }
    case "player-in":
      if (samePerson(player, characterSeat(player.personaId)))
        return present(player.personaId)?.spaceId === condition.space;
      return world.visitors.some(
        (visitor) => samePerson(visitor, player) && visitor.spaceId === condition.space,
      );
    case "player-holds": {
      const thing = present(condition.thing);
      if (!thing) return false;
      if (samePerson(player, characterSeat(player.personaId)))
        return thing.heldBy?.kind === "character" && thing.heldBy.objectId === player.personaId;
      return world.holds(player.personaId, condition.thing);
    }
    case "acted":
      return matchingActs(condition, world, player).length > 0;
    case "sensed":
    case "sound-stopped":
    case "sound-returned":
    case "dropped":
      return (
        world.evidence?.some((fact) => {
          if (!samePerson(player, fact)) return false;
          if (condition.is === "dropped")
            return (
              fact.is === "acted" &&
              fact.act === "drop" &&
              fact.thing === condition.thing &&
              (condition.space === undefined || condition.space === fact.space)
            );
          return (
            fact.is === condition.is &&
            ("sound" in condition
              ? "sound" in fact && condition.sound === fact.sound
              : "thing" in fact && condition.thing === fact.thing)
          );
        }) === true
      );
  }
}
