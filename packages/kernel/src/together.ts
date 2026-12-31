// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { type Holder, sameHolder, standsIn, type WorldState } from "@clockgrove/domain";
import {
  type Body,
  type CarryingMap,
  type CarryingRefusal,
  carriedLoad,
  freeHands,
  UNITS_PER_HAND,
} from "./visitor/loads.js";

/** What one person can ask another to do with them. */
export type HelpKind = "lift" | "leg-up" | "hold" | "steady";

export const HELP_KINDS: readonly HelpKind[] = ["lift", "leg-up", "hold", "steady"];

type Exit = CarryingMap["spaces"][number]["exits"][number];

/** What others are doing for the person who takes a way. */
export interface WayHelp {
  /** Someone gives them a leg up. */
  readonly legUp: boolean;
  /** Someone steadies this way where they stand. */
  readonly steadied: boolean;
}

/**
 * Why a way that needs a second person cannot be taken with the help at hand, with what would
 * work; undefined when it can. A `high` way needs a leg up, and a `steady` way someone steadying it.
 */
export function wayHelpDenial(
  exit: Exit,
  help: WayHelp = { legUp: false, steadied: false },
): CarryingRefusal | undefined {
  const way = exit.way ?? {};
  if (way.high && !help.legUp)
    return {
      code: "out-of-reach",
      reason: `The way ${exit.name} is out of your reach alone. You could ask someone here for a leg up.`,
    };
  if (way.steady && !help.steadied)
    return {
      code: "unsteady",
      reason: `The way ${exit.name} will not hold still for one. You could ask someone here to steady it.`,
    };
  return;
}

/** A helper stays behind. A leg up is personal, a hand on the way steadies it for everyone. */
export function crossingHelpDenial(
  state: WorldState,
  spaceId: string,
  exit: Exit,
  person: Holder,
  crossing: readonly Holder[] = [person],
  longReach = false,
) {
  if (!exit.way?.high && !exit.way?.steady) return;
  let legUp = longReach,
    steadied = false;
  for (const one of state.waySupport ?? []) {
    if (
      !one.agreed ||
      one.spaceId !== spaceId ||
      one.exit !== exit.name ||
      crossing.some((other) => sameHolder(one.helper, other)) ||
      !standsIn(state, one.helper, spaceId)
    )
      continue;
    if (one.help !== "leg-up") steadied = true;
    else if (
      person.kind === "character"
        ? one.forCharacterId === person.objectId
        : !one.forCharacterId && one.by === person.personaId
    )
      legUp = true;
  }
  return wayHelpDenial(exit, { legUp, steadied });
}

/**
 * Why a body holding `held` (bearing `shared` with another, and keeping `steadying` hands on ways it
 * steadies) cannot give `help`, as words that follow its name ("has no hands", "has no hand free");
 * undefined when it can. A hand on a steadied way holds nothing else until it lets go.
 *
 * - **lift**: its share of `thing` (half) with what it holds is not too much;
 * - **leg-up**: two hands, both free;
 * - **hold**: `thing` with what it holds is not too much;
 * - **steady**: a free hand.
 */
export function helperDenial(
  policy: CarryingMap,
  state: WorldState,
  body: Body,
  held: readonly ObjectId[],
  help: HelpKind,
  thing?: ObjectId,
  shared: readonly ObjectId[] = [],
  steadying = 0,
): string | undefined {
  if (body.hands < 1) return "has no hands to help with";
  if (body.hands <= steadying) return "has no hand free";
  const free = freeHands(body, steadying);
  const now = carriedLoad(policy, state, free, held, shared);
  switch (help) {
    case "leg-up":
      if (body.hands < 2) return "needs two hands to give a leg up";
      return now.units || steadying ? "needs both hands free to give a leg up" : undefined;
    case "steady":
      return now.units > (free.hands - 1) * UNITS_PER_HAND ? "has no hand free" : undefined;
    case "lift":
    case "hold": {
      if (!thing) return "has nothing to take";
      const share =
        help === "lift"
          ? carriedLoad(policy, state, free, held, [...shared, thing])
          : carriedLoad(policy, state, free, [...held, thing], shared);
      if (share.band !== "too-much") return;
      return share.units > free.hands * UNITS_PER_HAND
        ? "has no hands free for it"
        : "could not bear the weight of it";
    }
  }
}
