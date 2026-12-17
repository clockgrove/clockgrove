import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
import type { Possession, VisitorMobility } from "./mobility.js";
import { describeUseCondition, type ObjectUse } from "./visitor-use.js";

interface Description {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** Public fields of a validated pack visitor policy. */
export interface VisitorMap {
  readonly mobility?: VisitorMobility;
  readonly entrySpaceId: string;
  readonly spaces: readonly (Description & {
    readonly exits: readonly { readonly name: string; readonly to: string }[];
    readonly denyEntry?: string;
  })[];
  readonly entities: readonly (Description & {
    readonly toolUses?: readonly ObjectUse[];
    readonly targetUses?: readonly ObjectUse[];
    readonly visitorUses?: readonly ObjectUse[];
  })[];
}

/** Facts recorded for one persona in a single timeline, in journal order. */
export type VisitorTransition =
  | { readonly kind: "joined"; readonly spaceId: SpaceId }
  | {
      readonly kind: "moved";
      readonly fromSpaceId: SpaceId;
      readonly exit: string;
      readonly spaceId: SpaceId;
    };

type VisitorRefusal = {
  readonly ok: false;
  readonly code: "not-joined" | "unknown-space" | "no-exit" | "entry-denied";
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

/** Resolve an authorized action against the latest anchor. Resuming emits no transition. */
export function decideVisitorAction(
  policy: VisitorMap,
  anchor: SpaceId | null,
  action: { readonly kind: "join" } | { readonly kind: "move"; readonly exit: string },
):
  | VisitorRefusal
  | {
      readonly ok: true;
      readonly spaceId: SpaceId;
      readonly transition: VisitorTransition | null;
    } {
  if (anchor === null) {
    if (action.kind === "move") return notJoined;
    const spaceId = decodeOpaqueId(policy.entrySpaceId, "SpaceId");
    return { ok: true, spaceId, transition: { kind: "joined", spaceId } };
  }
  const current = policy.spaces.find(({ id }) => id === anchor);
  if (!current) return unknownSpace;
  if (action.kind === "join") {
    if (current.denyEntry !== undefined) return entryDenial(current.denyEntry);
    return { ok: true, spaceId: anchor, transition: null };
  }
  const exit = current.exits.find(({ name }) => name === action.exit);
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
  | { readonly ok: true; readonly spaceId: SpaceId }
  | { readonly ok: false; readonly code: "discontinuous-history" } {
  const expected = transition.kind === "joined" ? null : transition.fromSpaceId;
  return anchor === expected
    ? { ok: true, spaceId: transition.spaceId }
    : { ok: false, code: "discontinuous-history" };
}

/** Project only public local descriptions in pack order from the current timeline state. */
export function lookAsVisitor(
  policy: VisitorMap,
  anchor: SpaceId | null,
  state: WorldState,
  possessions: readonly Possession[] = [],
):
  | VisitorRefusal
  | {
      readonly ok: true;
      readonly spaceId: SpaceId;
      readonly name: string;
      readonly description: string;
      readonly exits: readonly {
        readonly name: string;
        readonly to: SpaceId;
        readonly destination: string;
      }[];
      readonly entities: readonly (Description & {
        readonly id: ObjectId;
        readonly damageEventId?: string;
      })[];
    } {
  if (anchor === null) return notJoined;
  const spaces = new Map(policy.spaces.map((space) => [space.id, space]));
  const current = spaces.get(anchor);
  if (!current) return unknownSpace;
  if (current.denyEntry !== undefined) return entryDenial(current.denyEntry);
  const held = new Set(possessions.map(({ objectId }) => objectId));
  const local = new Map<string, WorldEntity>();
  for (const entity of state.entities) {
    if (
      !held.has(entity.objectId) &&
      !entity.containment?.containerId &&
      entity.spaceId === anchor &&
      (!entity.lifecycle || entity.lifecycle.status === "active")
    ) {
      local.set(entity.objectId, entity);
    }
  }
  return {
    ok: true,
    spaceId: anchor,
    name: current.name,
    description: current.description,
    exits: current.exits.map(({ name, to }) => ({
      name,
      to: decodeOpaqueId(to, "SpaceId"),
      destination: spaces.get(to)!.name,
    })),
    entities: policy.entities.flatMap(({ id, name, description }) => {
      const entity = local.get(id);
      return entity
        ? [
            {
              id: entity.objectId,
              name,
              description: description + describeUseCondition(entity.useCondition),
              ...(entity.useCondition?.damageEventId && {
                damageEventId: entity.useCondition.damageEventId,
              }),
            },
          ]
        : [];
    }),
  };
}
