import {
  decodeOpaqueId,
  type ObjectId,
  type PrincipalId,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { createWorldState, goneTo, reduceWorldEvent, type WorldState } from "@clockgrove/domain";
import {
  bodyOf,
  carriedLoad,
  decideVisitorMobility,
  hidesVisitorItems,
  type MobilityAction,
  type MobilityState,
  neededUntilNow,
  type Possession,
  VISITOR_BODY_KIND,
  type VisitorMap,
  type VisitorObserver,
  visitorDark,
  visitorInventory,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type Held, refused, settling, type VisitorAct, withPerceptions } from "./act.js";
import { causedEvents } from "./causing.js";
import { deedsOfMove, perceiveDeeds, type RecordedDeed } from "./deeds.js";
import { VISITOR_TRANSITION } from "./events.js";
import type { InstalledVisitorPolicy, PerceiveRecorded, RecordedVisitorEvent } from "./family.js";

export interface VisitorHoldings {
  readonly possessions: readonly Possession[];
  readonly presentPersonas: readonly WorldPersonaId[];
  readonly presentRecipient?: {
    readonly recipientPersonaId: WorldPersonaId;
    readonly recipientPrincipalId: PrincipalId;
    readonly recipientWorldMembershipId: WorldMembershipId;
  };
}

/** A change of what a visitor holds, or what is inside what, within one room. */
type LocalAction = Exclude<MobilityAction, { kind: "crossSpace" }>;

/** The visitor a recorded act names, holding the thing it moved. */
export function heldByActor(
  objectId: ObjectId,
  payload: Readonly<Record<string, unknown>>,
): Possession {
  const personaId = decodeOpaqueId(payload.personaId, "WorldPersonaId");
  return { objectId, holder: { kind: "persona", personaId } };
}

/** Use the same public handles and lit groups for look and the committed mobility receipt. */
export function publicVisitorInventory(
  policy: VisitorMap,
  current: MobilityState,
  spaceId: SpaceId,
  visitor: VisitorObserver,
) {
  const held = visitorInventory(current.possessions, visitor.personaId);
  if (!held.length || !hidesVisitorItems(policy)) return held;
  const lit = !visitorDark(policy, spaceId, current.state, visitor.senses);
  const inventory = new Set(
    held.flatMap((id) => {
      const item = visitorItemById(policy, id);
      if (!item?.discoverBy && !item?.group) return [id];
      const view = visitorItem(policy, visitor, item, lit);
      return view ? [view.id] : [];
    }),
  );
  return [...inventory];
}

/** A recorded change of who holds a thing, or of the space things and people are in. */
export interface MobilityPayload {
  readonly action: MobilityAction;
  /** The character that did it because the visitor asked; absent, the visitor did. */
  readonly asked?: ObjectId;
  /** What it did to what is another's, when residents could perceive that. */
  readonly deeds?: readonly RecordedDeed[];
  readonly witnesses: readonly ObjectId[];
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly revision: string;
  readonly simulationTime: string;
  readonly kind: MobilityAction["kind"];
  readonly objectIds: readonly ObjectId[];
  readonly versions: ReturnType<typeof decideVisitorMobility>["versions"];
}

/** The frame of a space as the installed pack defines it; a missing or ambiguous one has none. */
export function frameOf({ spaceDefinitions = [] }: InstalledVisitorPolicy, spaceId: SpaceId) {
  const rooms = spaceDefinitions.filter((room) => room.id === spaceId);
  return decodeOpaqueId(rooms.length === 1 ? rooms[0]!.frame.frameId : spaceId, "SpatialFrameId");
}

/** The map an act on things is judged on: the pack's, with its plain facts and its spaces. */
export function installedMap({
  policy,
  facts,
  spaceDefinitions,
}: InstalledVisitorPolicy): Parameters<typeof decideVisitorMobility>[0] {
  if (!spaceDefinitions)
    throw new TypeError("visitor mobility requires installed space definitions");
  return { ...policy, ...(facts && { facts }), spaceDefinitions };
}

/** Moves what the visitor holds: one thing at hand, or all of it into another space. */
export function movePossessions(
  { installed, state, senses, personaId, request }: VisitorAct,
  { holdings, anchor: spaceId }: Held,
  action: LocalAction | SpaceId,
  /** The exit a crossing takes, whose way a carrying world reads. */
  exit?: string,
) {
  const { inputs } = request.authorityDecision;
  const policy = installedMap(installed);
  // Missing or ambiguous rooms must reach the kernel's hierarchy refusal, even without a frame.
  const resolved: MobilityAction =
    typeof action === "string"
      ? {
          kind: "crossSpace",
          spaceId: action,
          frameId: frameOf(installed, action),
          ...(exit !== undefined && { exit }),
        }
      : action;
  // A heavily laden crossing is loud: its transition says so to those who witness it.
  const laden =
    resolved.kind === "crossSpace" &&
    policy.carrying === true &&
    carriedLoad(
      policy,
      state,
      bodyOf(policy, VISITOR_BODY_KIND),
      visitorInventory(holdings.possessions, personaId),
    ).band !== "easy";
  const result = decideVisitorMobility(
    policy,
    { state, possessions: holdings.possessions },
    { spaceId, personaId, senses, roles: inputs.roles, presentPersonas: holdings.presentPersonas },
    resolved,
  );
  const evidence = { kind: resolved.kind, objectIds: result.objectIds, versions: result.versions };
  if (!result.ok) return { ...result, evidence };
  const next = createWorldState({ ...result.state, revision: state.revision + 1n });
  return {
    ok: true as const,
    evidence,
    ...(laden && { laden: true as const }),
    next,
    inventory: publicVisitorInventory(
      installed.policy,
      { state: next, possessions: result.possessions },
      resolved.kind === "crossSpace" ? resolved.spaceId : spaceId,
      { personaId, senses },
    ),
    payload: {
      action: resolved,
      witnesses: resolved.kind === "crossSpace" ? [] : mobilityWitnesses(state, spaceId),
      spaceId,
      personaId,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      ...evidence,
    } satisfies MobilityPayload as MobilityPayload,
  };
}

export function mobilityWitnesses(state: WorldState, spaceId: SpaceId) {
  return state.entities
    .filter(
      (actor) =>
        actor.spaceId === spaceId &&
        (actor.needs || actor.conversationMode) &&
        (!actor.lifecycle || actor.lifecycle.status === "active"),
    )
    .map((actor) => actor.objectId)
    .sort();
}

/**
 * Puts down everything `personaId` holds where they stand, one ordinary drop for each, as they leave
 * the world. No binding is consulted, so leaving is never refused for what is held. Others may share
 * the persona, each in a place of their own: what they hold elsewhere stays with them.
 */
export function putDownPossessions(
  state: WorldState,
  possessions: readonly Possession[],
  personaId: WorldPersonaId,
  spaceId: SpaceId,
) {
  const here = new Set(
    state.entities.filter((entity) => entity.spaceId === spaceId).map(({ objectId }) => objectId),
  );
  const held = visitorInventory(possessions, personaId).filter((objectId) => here.has(objectId));
  if (held.length === 0) return;
  const witnesses = mobilityWitnesses(state, spaceId);
  const payloads = held.map((objectId, index): Movement["payload"] => {
    const moving = new Set([objectId]);
    for (const id of moving)
      for (const entity of state.entities)
        if (entity.containment?.containerId === id) moving.add(entity.objectId);
    return {
      action: { kind: "drop", objectId },
      witnesses,
      spaceId,
      personaId,
      revision: (state.revision + BigInt(index + 1)).toString(),
      simulationTime: state.simulationTime.toString(),
      kind: "drop",
      objectIds: [...moving],
      versions: [],
    };
  });
  return {
    payloads,
    evidence: {
      kind: "drop",
      objectIds: payloads.flatMap(({ objectIds }) => objectIds),
      versions: [],
    },
    next: createWorldState({ ...state, revision: state.revision + BigInt(held.length) }),
  };
}

export type PutDown = NonNullable<ReturnType<typeof putDownPossessions>>;

export type Movement = Extract<ReturnType<typeof movePossessions>, { ok: true }>;

/**
 * A crossing with what the old room did to everyone who left it recorded, so that their next
 * integration does not count time spent under its shelter as spent in the open.
 */
export function settlingWhoLeft(act: VisitorAct, movement: Movement) {
  if (movement.payload.action.kind !== "crossSpace") return { movement };
  const left = neededUntilNow(act.state, act.behavior.policy, new Set(movement.payload.objectIds));
  if (!left.length) return { movement };
  const lifecycle = causedEvents(act, movement.next, left);
  return {
    movement: { ...movement, next: lifecycle.reduce(reduceWorldEvent, movement.next) },
    lifecycle,
    remaining: act.locked.document.schedules,
  };
}

/** The world's refusal of a movement, with the evidence the journal keeps of it. */
export function refusedMovement(
  movement: Extract<ReturnType<typeof movePossessions>, { ok: false }>,
): WorldCommandAppend {
  return { ...refused(movement), mobility: movement.evidence };
}

/** Moves one thing within the visitor's room and records it. */
export function moveThing(act: VisitorAct, held: Held, action: LocalAction): WorldCommandAppend {
  const moved = movePossessions(act, held, action);
  if (!moved.ok) return refusedMovement(moved);
  const deeds = deedsOfMove(act, held, action);
  const movement = deeds.length ? { ...moved, payload: { ...moved.payload, deeds } } : moved;
  const append = act.append(VISITOR_TRANSITION, null, {
    movement,
    settlement: { ...settling(act), action: { kind: action.kind, after: movement.next } },
  });
  return perceivingMove(act, append, movement.next);
}

/** The committed move `append` begins with, as the residents about it perceived it. */
export function perceivingMove(
  act: VisitorAct,
  append: WorldCommandAppend,
  state: WorldState,
): WorldCommandAppend {
  const [event] = append.events;
  const perceive =
    event && recoverMobility({ ...event, commandId: act.commandId, attribution: act.attribution });
  if (!perceive) return append;
  return withPerceptions(
    act,
    append,
    state,
    (policy, options) => perceive(state, policy, options) ?? [],
  );
}

/** Moving a thing is seen, by those with the light to see it, when it did a deed. */
export function recoverMobility(
  event: Omit<RecordedVisitorEvent, "type">,
): PerceiveRecorded | undefined {
  const { action, spaceId, deeds } = event.payload as MobilityPayload;
  return deeds && action.kind !== "crossSpace"
    ? perceiveDeeds(event, deeds, { type: "visitor.mobility", targetId: action.objectId, spaceId })
    : undefined;
}

/** Apply only the recorded physical effects. Possessions fold separately by object and timeline. */
export function replayMobility(state: WorldState, payload: unknown): WorldState {
  const event = payload as Movement["payload"];
  if (
    event.revision !== (state.revision + 1n).toString() ||
    BigInt(event.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  const { action } = event;
  const moved = new Set(event.objectIds);
  const entities = state.entities.map((entity) => {
    if (!moved.delete(entity.objectId)) return entity;
    if (action.kind === "crossSpace") {
      const frame = state.spatialFrames.find((item) => item.frameId === action.frameId);
      if (!frame) throw new PartitionStateIntegrityError("malformed-document");
      return goneTo(entity, action.spaceId, {
        frameId: frame.frameId,
        frameVersion: frame.version,
        coordinates: frame.origin,
      });
    }
    if (entity.objectId !== action.objectId) return entity;
    const { containerId: _parent, ...base } = entity.containment!;
    return {
      ...entity,
      containment:
        action.kind === "placeInContainer" ? { ...base, containerId: action.containerId } : base,
    };
  });
  if (moved.size) throw new PartitionStateIntegrityError("malformed-document");
  return createWorldState({
    ...state,
    entities,
    revision: state.revision + 1n,
    simulationTime: BigInt(event.simulationTime) as WorldState["simulationTime"],
  });
}
