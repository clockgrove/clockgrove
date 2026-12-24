import {
  type BringingPolicy,
  decodeOpaqueId,
  type ObjectId,
  type SpaceId,
} from "@clockgrove/contracts";
import type { CommonsPolicy, WorldEntity, WorldState } from "@clockgrove/domain";
import type { LiveWorld } from "./live-world/world-rows.js";
import type { Possession, VisitorMobility } from "./mobility.js";
import type { StandingSound } from "./standing-sounds.js";
import {
  type HolderLookup,
  nameReading,
  remembersPassage,
  type VisitorObserver,
  visitorDark,
  visitorInView,
  visitorItem,
  visitorItemsOf,
  visitorSpace,
} from "./visitor-senses.js";
import { describeUseCondition, type ObjectUse } from "./visitor-use.js";

interface Description {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly proper?: true;
  readonly article?: string;
}

/** Public fields of a validated pack visitor policy. */
export interface VisitorMap {
  readonly stateConditions?: readonly {
    readonly entityId: string;
    readonly state: "found" | "marked" | "broken" | "opened" | "consumed";
    readonly actions?: readonly (ObjectUse | "listen" | "touch" | "referee")[];
    readonly dark?: boolean;
    readonly soundId?: string;
    readonly reason: string;
  }[];
  readonly standingSounds?: readonly StandingSound[];
  readonly mobility?: VisitorMobility;
  readonly commons?: CommonsPolicy;
  /** The world opts into carrying ([carrying](../docs/carrying.md)). */
  readonly carrying?: true;
  readonly entrySpaceId: string;
  /** How many visitors may have a place at once; absent, any number. */
  readonly maximumPlayers?: number;
  readonly spaces: readonly (Description & {
    readonly exits: readonly {
      readonly name: string;
      readonly lit?: boolean;
      readonly reverse?: string;
      readonly to: string;
      readonly way?: {
        readonly width?: "tight" | "ordinary" | "wide";
        readonly bears?: number;
        readonly climb?: true;
        /** Out of one person's reach: it takes a leg up (together.md). */
        readonly high?: true;
        /** It will not hold still for one person: someone must steady it (together.md). */
        readonly steady?: true;
      };
    }[];
    readonly dark?: boolean;
    readonly lights?: readonly string[];
    readonly denyEntry?: string;
  })[];
  /** What visitors may bring into the world, from the pack's visitor policy. */
  readonly bringing?: BringingPolicy;
  readonly entities: readonly (Description & {
    readonly light?: boolean;
    readonly discoverBy?: "listen" | "touch";
    readonly group?: string;
    readonly toolUses?: readonly ObjectUse[];
    readonly targetUses?: readonly ObjectUse[];
    readonly visitorUses?: readonly ObjectUse[];
    readonly irreversible?: boolean;
    readonly irreversibleUses?: readonly ObjectUse[];
    readonly media?: {
      readonly kind: "recording" | "photograph" | "film";
      readonly transcript?: string;
      readonly description?: string;
      readonly assetId?: string;
      readonly playerId?: string;
      /** Absent, a photograph or film needs light and a recording doesn't. */
      readonly needsLight?: boolean;
      /** Any working thing the world names as some medium's player will do. */
      readonly needsPlayer?: true;
      /** A brought thing's desk item: its words are kept beside the journal, never in this map. */
      readonly mediaId?: string;
    };
  })[];
  /**
   * What visitors brought into a hosted world (`broughtItem`), as if it followed `entities`. It is
   * a list of its own so that a new one never copies the pack's; the index of a map's items covers both.
   */
  readonly brought?: VisitorMap["entities"];
}

/** Facts recorded for one persona in a single timeline, in journal order. */
export type VisitorTransition =
  | { readonly kind: "joined"; readonly spaceId: SpaceId }
  | {
      readonly kind: "moved";
      readonly fromSpaceId: SpaceId;
      readonly exit: string;
      readonly spaceId: SpaceId;
      /** A carrying world's visitor crossed heavily laden, and so loudly. */
      readonly laden?: true;
    }
  /** `spaceId` is where they stood; they are nowhere until they join again. */
  | { readonly kind: "left"; readonly spaceId: SpaceId };

/** Where the transition leaves its visitor: nowhere once they left the world. */
export function placeAfter(transition: VisitorTransition): SpaceId | null {
  return transition.kind === "left" ? null : transition.spaceId;
}

/** Where the transition took its visitor from: nowhere when they joined. */
export function placeBefore(transition: VisitorTransition): SpaceId | null {
  if (transition.kind === "joined") return null;
  return transition.kind === "left" ? transition.spaceId : transition.fromSpaceId;
}

type VisitorRefusal = {
  readonly ok: false;
  readonly code: "not-joined" | "unknown-space" | "no-exit" | "too-dark" | "entry-denied";
  readonly reason: string;
};

const notJoined = {
  ok: false,
  code: "not-joined",
  reason: "Join as a visitor first.",
} as const;

const unknownSpace = {
  ok: false,
  code: "unknown-space",
  reason: "This space is unavailable to visitors.",
} as const;

function entryDenial(reason: string): VisitorRefusal {
  return { ok: false, code: "entry-denied", reason };
}

type Room = VisitorMap["spaces"][number];

function reverseExit(policy: VisitorMap, room: Room, exit: Room["exits"][number]) {
  const returns =
    policy.spaces.find((s) => s.id === exit.to)?.exits.filter((e) => e.to === room.id) ?? [];
  if (exit.reverse !== undefined) return exit.reverse;
  const named = returns.filter((e) => e.reverse === exit.name);
  if (named.length === 1) return named[0]?.name;
  if (
    returns.length === 1 &&
    returns[0]?.reverse === undefined &&
    room.exits.filter((e) => e.to === exit.to).length === 1
  )
    return returns[0]?.name;
  return;
}

export function remembersVisitorExit(
  policy: VisitorMap,
  visitor: VisitorObserver,
  room: Room,
  exit: Room["exits"][number],
) {
  return remembersPassage(
    visitor,
    decodeOpaqueId(room.id, "SpaceId"),
    exit.to,
    exit.name,
    reverseExit(policy, room, exit),
  );
}

/** Resolve an authorized action against the latest anchor. Resuming emits no transition. */
export function decideVisitorAction(
  policy: VisitorMap,
  anchor: SpaceId | null,
  action:
    | { readonly kind: "join" }
    | { readonly kind: "leave" }
    | { readonly kind: "move"; readonly exit: string },
  visitor?: VisitorObserver & { readonly state: WorldState },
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
  if (
    visitorDark(policy, anchor, visitor?.state, visitor?.senses) &&
    !exit?.lit &&
    !(visitor && exit && remembersVisitorExit(policy, visitor, current, exit))
  )
    return { ok: false, code: "too-dark", reason: "It is too dark to find that way." };
  if (!exit) return { ok: false, code: "no-exit", reason: "There is no such exit here." };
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

/** Fold a recorded fact without reapplying today's pack policy. */
export function replayVisitorTransition(
  anchor: SpaceId | null,
  transition: VisitorTransition,
):
  | { readonly ok: true; readonly spaceId: SpaceId | null }
  | { readonly ok: false; readonly code: "discontinuous-history" } {
  return anchor === placeBefore(transition)
    ? { ok: true, spaceId: placeAfter(transition) }
    : { ok: false, code: "discontinuous-history" };
}

type Look =
  | VisitorRefusal
  | {
      readonly ok: true;
      readonly spaceId: SpaceId;
      readonly name: string;
      readonly proper?: true;
      readonly article?: string;
      readonly description: string;
      readonly exits: readonly {
        readonly name: string;
        readonly to: SpaceId;
        readonly destination: string;
        readonly destinationProper?: true;
        readonly destinationArticle?: string;
      }[];
      readonly entities: readonly (Description & {
        readonly id: ObjectId;
        readonly damageEventId?: string;
      })[];
    };

/** Project only public local descriptions in pack order from the current timeline state. */
export function lookAsVisitor(
  policy: VisitorMap,
  anchor: SpaceId | null,
  state: WorldState,
  possessions: readonly Possession[] = [],
  visitor?: VisitorObserver,
): Look {
  return look(policy, anchor, state, possessions, undefined, visitor);
}

function look(
  policy: VisitorMap,
  anchor: SpaceId | null,
  state: WorldState,
  possessions: readonly Possession[],
  holders: HolderLookup | undefined,
  visitor: VisitorObserver | undefined,
): Look {
  if (anchor === null) return notJoined;
  const current = visitorSpace(policy, anchor);
  if (!current) return unknownSpace;
  if (current.denyEntry !== undefined) return entryDenial(current.denyEntry);
  if (visitorDark(policy, anchor, state, visitor?.senses))
    return {
      ok: true,
      spaceId: anchor,
      name: "Darkness",
      description: "It is too dark to see.",
      exits: [],
      entities: [],
    };
  const groups = new Set<string>();
  const local = new Map<string, WorldEntity>();
  for (const [id, seen] of visitorInView(
    policy,
    { state, possessions },
    visitor,
    anchor,
    holders,
  ) ?? [])
    if (seen.loose && !seen.held) local.set(id, seen.entity);
  return {
    ok: true,
    spaceId: anchor,
    name: current.name,
    ...nameReading(current),
    description: current.description,
    exits: current.exits.map(({ name, to }) => {
      const destination = visitorSpace(policy, to)!;
      const { proper, article } = nameReading(destination);
      return {
        name,
        to: decodeOpaqueId(to, "SpaceId"),
        destination: destination.name,
        ...(proper && { destinationProper: proper }),
        ...(article !== undefined && { destinationArticle: article }),
      };
    }),
    // Only the items describing the things here, in pack order.
    entities: visitorItemsOf(policy, local.keys()).flatMap((item) => {
      const entity = local.get(item.id)!;
      const view = visitorItem(policy, visitor, item, true);
      if (!view) return [];
      if (item.group) {
        if (groups.has(item.group)) return [];
        groups.add(item.group);
        return [view];
      }
      return [
        {
          ...view,
          description: view.description + describeUseCondition(entity.useCondition),
          ...(entity.useCondition?.damageEventId && {
            damageEventId: entity.useCondition.damageEventId,
          }),
        },
      ];
    }),
  };
}

/**
 * The spaces a look from `anchor` reads: the anchor and, when the pack makes it dark, every space
 * whose flames light it. Things anywhere else cannot change what the look sees.
 */
export function lookSpaces(policy: VisitorMap, anchor: SpaceId): readonly string[] {
  if (!visitorSpace(policy, anchor)?.dark) return [anchor];
  return [
    anchor,
    ...policy.spaces
      .filter((space) => space.id !== anchor && space.lights?.includes(anchor))
      .map((space) => space.id),
  ];
}

/**
 * `lookAsVisitor` on a live world, reading only the rows of the spaces the look sees (#1964), with
 * `holders`, the lookup from thing to holder that the possessions' owner keeps, so the look reads
 * the holders of the things in view and no others. A world that cannot give that place is looked
 * at whole, with the same answer.
 */
export function lookAsVisitorOnLiveWorld(
  policy: VisitorMap,
  anchor: SpaceId | null,
  live: LiveWorld,
  holders: HolderLookup = new Map(),
  visitor?: VisitorObserver,
): Look {
  const place = anchor === null ? undefined : live.place({ spaces: lookSpaces(policy, anchor) });
  if (place === undefined) return look(policy, anchor, live.state, [], holders, visitor);
  try {
    return look(policy, anchor, place.state, [], holders, visitor);
  } finally {
    place.release();
  }
}
