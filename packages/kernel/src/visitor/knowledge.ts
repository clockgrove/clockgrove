import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { VisitedPlace, WorldEntity } from "@clockgrove/domain";
import { op, visit } from "./steps.js";

/** Which half of a way between two places this one records; `returns` when the other turned them away. */
// package-export
export type PlaceHalf = "departs" | "arrives" | "returns";

/** Facts recorded for one persona in a single timeline, in journal order. */
// package-export
export type VisitorTransition =
  | { readonly kind: "joined"; readonly spaceId: SpaceId }
  | {
      readonly kind: "moved";
      readonly fromSpaceId: SpaceId;
      readonly exit: string;
      readonly spaceId: SpaceId;
      /** A carrying world's visitor crossed heavily laden, and so loudly. */
      readonly laden?: true;
      /** The other room is in another place of the world, which records its own half of the way. */
      readonly crossing?: PlaceHalf;
    }
  /** `spaceId` is where they stood; they are nowhere until they join again. */
  | { readonly kind: "left"; readonly spaceId: SpaceId };

/** Where the transition leaves its visitor: nowhere once they left the world. */
// package-export
export function placeAfter(transition: VisitorTransition): SpaceId | null {
  if (transition.kind === "left") return null;
  return transition.kind === "moved" && transition.crossing === "departs"
    ? null
    : transition.spaceId;
}

/** Where the transition took its visitor from: nowhere when they joined. */
// package-export
export function placeBefore(transition: VisitorTransition): SpaceId | null {
  if (transition.kind === "joined") return null;
  return transition.kind === "left" ? transition.spaceId : transition.fromSpaceId;
}

/** Whether the transition brings its visitor in from outside the place: a join, or an arrival. */
// package-export
export function comesIn(transition: VisitorTransition): boolean {
  return (
    transition.kind === "joined" ||
    (transition.kind === "moved" && transition.crossing === "arrives")
  );
}

// package-export
export type Discovery = {
  readonly kind: "discovered";
  readonly touch?: true;
  /** An ordinary thing felt in the dark, theirs to name only until they leave the room. */
  readonly felt?: true;
  readonly personaId: WorldPersonaId;
  readonly objectId: ObjectId;
};
type Crossing = Extract<VisitorTransition, { kind: "moved" }> & {
  readonly personaId: WorldPersonaId;
};
// package-export
export type VisitorSenseFact =
  | Discovery
  | Crossing
  | {
      readonly kind: "hid";
      readonly personaId: WorldPersonaId;
      readonly objectId: ObjectId;
    }
  | {
      readonly kind: "light-changed";
      readonly personaId: WorldPersonaId;
      readonly objectId: ObjectId;
      readonly burning: boolean;
      readonly light?: NonNullable<WorldEntity["light"]>;
      readonly asked?: ObjectId;
    };

// package-export
export interface VisitorSenses {
  readonly places?: readonly VisitedPlace[];
  readonly burning: readonly ObjectId[];
  readonly discoveries: readonly Discovery[];
  /** Ordinary things this visitor has felt, or put down, in the room they are in. */
  readonly felt?: readonly ObjectId[];
  readonly crossings: readonly Crossing[];
  /**
   * Hidden things a visitor carried out of the room they were hidden in and that lie, or are
   * carried, outside it now. In the light each reads as an ordinary thing to everyone; in the dark
   * it stays hidden from those who have not found it. Living observers include their own discoveries here.
   */
  readonly shown?: readonly ObjectId[];
}

// package-export
export const emptyVisitorSenses: VisitorSenses = { burning: [], discoveries: [], crossings: [] };
// package-export
export interface VisitorObserver {
  readonly personaId: WorldPersonaId;
  readonly senses: VisitorSenses;
}

// package-export
export function remembersPassage(
  visitor: VisitorObserver,
  from: SpaceId,
  to: string,
  exit: string,
  reverse?: string,
) {
  return visitor.senses.crossings.some(
    (c) =>
      c.personaId === visitor.personaId &&
      ((c.fromSpaceId === from && c.spaceId === to && c.exit === exit) ||
        (c.fromSpaceId === to && c.spaceId === from && c.exit === reverse)),
  );
}

const known = new WeakMap<VisitorSenses, Map<string, Set<string>>>();

/** The things this persona has discovered, grouped once per senses value. */
export function discoveries(visitor: VisitorObserver): ReadonlySet<string> {
  let byPersona = op(known.get(visitor.senses));
  if (!byPersona) {
    byPersona = new Map();
    for (const d of visitor.senses.discoveries) {
      visit();
      const set = op(byPersona.get(d.personaId)) ?? new Set();
      op(set.add(d.objectId));
      op(byPersona.set(d.personaId, set));
    }
    op(known.set(visitor.senses, byPersona));
  }
  return op(byPersona.get(visitor.personaId)) ?? new Set();
}

export function discovered(visitor: VisitorObserver | undefined, id: string) {
  return visitor && discoveries(visitor).has(id);
}

/** Whether the dark hides no more of a thing than its look: hands or ears told it from the rest. */
// package-export
export function knownByFeel(
  visitor: VisitorObserver | undefined,
  item: { readonly id: string; readonly discoverBy?: string },
) {
  return !!item.discoverBy || !!visitor?.senses.felt?.some((id) => id === item.id);
}

const shownSets = new WeakMap<readonly ObjectId[], ReadonlySet<string>>();

/** Whether this observer can distinguish a shown thing in the light. */
export function shownLit(visitor: VisitorObserver | undefined, id: string, lit: boolean) {
  const shown = visitor?.senses.shown;
  if (!lit || !shown) return false;
  let ids = op(shownSets.get(shown));
  if (!ids) {
    const members = new Set<string>();
    for (const member of shown) {
      visit();
      op(members.add(member));
    }
    ids = members;
    op(shownSets.set(shown, ids));
  }
  return op(ids.has(id));
}

/** Whether a hidden thing is known to this visitor here: found, or shown and seen in the light. */
export function seenHidden(visitor: VisitorObserver | undefined, id: string, lit: boolean) {
  return discovered(visitor, id) || shownLit(visitor, id, lit);
}
