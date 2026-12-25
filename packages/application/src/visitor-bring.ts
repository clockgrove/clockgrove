import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, type WorldEntity, type WorldState } from "@clockgrove/domain";
import {
  BROUGHT_ARCHETYPES,
  type BroughtKind,
  bringingRule,
  broughtItem,
  broughtObjectId,
  type VisitorMap,
  withoutThing as without,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "./partition-state.js";

export {
  type BroughtKind,
  broughtNeedsLight,
  broughtObjectId,
  perceivedWords,
} from "@clockgrove/kernel";

/**
 * What the command's lock found of the desk item a bring names: the caller's own item, kept or
 * reduced to its words, and the SHA-256 of those words. The words themselves never leave the
 * database here, so they can never reach the journal.
 */
export interface BringingItem {
  readonly item: string;
  readonly kind: BroughtKind;
  readonly wordsSha256: string;
}

/** A thing brought into this partition, as its `visitor.brought` event records it. */
export interface BroughtThing {
  readonly objectId: ObjectId;
  /** Who brought it, and so may delete it. */
  readonly personaId: WorldPersonaId;
  readonly mediaId: string;
  readonly mediaKind: BroughtKind;
}

/**
 * The `visitor.brought` payload: the thing, the desk's random media id, who brought it, where, and
 * the fingerprint of the words. Never the file, its name, the description or the transcript.
 */
export interface BroughtPayload {
  readonly objectId: ObjectId;
  readonly mediaId: string;
  readonly mediaKind: BroughtKind;
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly frameId: string;
  readonly wordsSha256: string;
  readonly revision: string;
  readonly simulationTime: string;
}

/**
 * The `visitor.withdrawn` payload: a deleted thing left the world, from where, and whether its
 * bringer or the world's owner took it out, or the world itself did because the `desk` no longer keeps
 * its file. Who did is the event's attribution.
 */
export interface WithdrawnPayload {
  readonly objectId: ObjectId;
  readonly mediaId: string;
  readonly by: "bringer" | "owner" | "desk";
  readonly spaceId: SpaceId;
  readonly revision: string;
  readonly simulationTime: string;
}

function broughtEntity(
  state: WorldState,
  objectId: ObjectId,
  kind: BroughtKind,
  spaceId: SpaceId,
  frameId: string,
): WorldEntity | undefined {
  const frame = state.spatialFrames.find((item) => item.frameId === frameId);
  if (!frame) return;
  return {
    objectId,
    spaceId,
    archetypeId: BROUGHT_ARCHETYPES[kind],
    pose: { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin },
    containment: { kind: "object", capacity: 1 },
  };
}

type Refusal = { readonly ok: false; readonly code: string; readonly reason: string };

/**
 * The player's own act brings their desk item into the room as a new thing in their hands. Refused
 * when the item isn't theirs (or not passed), was brought already, or its kind is no longer one
 * the world's bringing rules take.
 */
export function bringThing(
  policy: VisitorMap,
  spaceDefinitions: readonly { id: string; frame: { frameId: string } }[],
  state: WorldState,
  brought: readonly BroughtThing[],
  item: BringingItem | undefined,
  personaId: WorldPersonaId,
  spaceId: SpaceId,
): Refusal | { readonly ok: true; readonly next: WorldState; readonly payload: BroughtPayload } {
  if (!item)
    return {
      ok: false,
      code: "absent",
      reason: "You have no photo or recording that passed the desk with that id.",
    };
  if (brought.some((thing) => thing.mediaId === item.item))
    return { ok: false, code: "unavailable", reason: "That is already in the world." };
  if (bringingRule(policy.bringing, item.kind) === undefined)
    return {
      ok: false,
      code: "policy-denied",
      reason: "This world doesn't take this kind of file.",
    };
  const objectId = broughtObjectId(item.item);
  const rooms = spaceDefinitions.filter((room) => room.id === spaceId);
  const entity =
    rooms.length === 1
      ? broughtEntity(state, objectId, item.kind, spaceId, rooms[0]!.frame.frameId)
      : undefined;
  if (!entity || state.entities.some((other) => other.objectId === objectId))
    return { ok: false, code: "unavailable", reason: "Nothing can be brought here." };
  const next = createWorldState({
    ...state,
    entities: [...state.entities, entity],
    revision: state.revision + 1n,
  });
  return {
    ok: true,
    next,
    payload: {
      objectId,
      mediaId: item.item,
      mediaKind: item.kind,
      personaId,
      spaceId,
      frameId: entity.pose.frameId,
      wordsSha256: item.wordsSha256,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    },
  };
}

/** Folds a recorded bring: the same thing, at the same revision, or the journal is not intact. */
export function replayBrought(state: WorldState, payload: unknown): WorldState {
  const event = payload as BroughtPayload;
  if (
    event.revision !== (state.revision + 1n).toString() ||
    BigInt(event.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  const entity = broughtEntity(
    state,
    event.objectId,
    event.mediaKind,
    event.spaceId,
    event.frameId,
  );
  if (
    !entity ||
    entity.objectId !== broughtObjectId(event.mediaId) ||
    state.entities.some((other) => other.objectId === event.objectId)
  )
    throw new PartitionStateIntegrityError("malformed-document");
  return createWorldState({
    ...state,
    entities: [...state.entities, entity],
    revision: state.revision + 1n,
    // The live clock may have moved past the last journaled event without one of its own.
    simulationTime: BigInt(event.simulationTime) as WorldState["simulationTime"],
  });
}

/** What the journal's own check says of a caller taking a brought thing out. */
export interface Withdrawal {
  readonly by: WithdrawnPayload["by"];
  /** The desk's item is still kept, so its deletion hasn't begun and the thing stays. */
  readonly held: boolean;
}

/**
 * Takes a brought thing out of the world once its file and words are erased, for whoever may delete
 * it: `withdrawal` is absent for anyone else.
 */
export function withdrawThing(
  state: WorldState,
  brought: readonly BroughtThing[],
  objectId: ObjectId,
  withdrawal: Withdrawal | undefined,
): Refusal | { readonly ok: true; readonly next: WorldState; readonly payload: WithdrawnPayload } {
  const thing = brought.find((item) => item.objectId === objectId);
  const entity = state.entities.find((item) => item.objectId === objectId);
  if (!thing || !entity)
    return { ok: false, code: "absent", reason: "Nothing a visitor brought has that id here." };
  if (withdrawal === undefined)
    return {
      ok: false,
      code: "policy-denied",
      reason: "Only whoever brought it, or the world's owner, can delete it.",
    };
  if (withdrawal.held)
    return {
      ok: false,
      code: "unavailable",
      reason: "Erase its file and words first (media erase).",
    };
  const next = createWorldState({
    ...without(state, objectId),
    revision: state.revision + 1n,
  });
  return {
    ok: true,
    next,
    payload: {
      objectId,
      mediaId: thing.mediaId,
      by: withdrawal.by,
      spaceId: entity.spaceId,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    },
  };
}

/** Folds a recorded withdrawal: the thing was there, and is gone at the recorded revision. */
export function replayWithdrawn(state: WorldState, payload: unknown): WorldState {
  const event = payload as WithdrawnPayload;
  if (
    event.revision !== (state.revision + 1n).toString() ||
    BigInt(event.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  if (!state.entities.some((entity) => entity.objectId === event.objectId))
    throw new PartitionStateIntegrityError("malformed-document");
  return createWorldState({
    ...without(state, event.objectId),
    revision: state.revision + 1n,
    simulationTime: BigInt(event.simulationTime) as WorldState["simulationTime"],
  });
}

/**
 * A past state as it is shown: without the things withdrawn since. The fold itself keeps them
 * until their withdrawal, so hashes still match; a state with none of them is returned as it is.
 */
export function shownWithout(state: WorldState, withdrawn: ReadonlySet<string>): WorldState {
  const gone = state.entities.filter((entity) => withdrawn.has(entity.objectId));
  return gone.reduce((shown, { objectId }) => createWorldState(without(shown, objectId)), state);
}

/**
 * The visitor map with the partition's brought things beside the pack's own (`broughtItem`), so the
 * pack's list is neither copied nor read however often what was brought changes.
 */
export function withBrought(policy: VisitorMap, brought: readonly BroughtThing[]): VisitorMap {
  if (brought.length === 0) return policy;
  // One map per pack and list, so what the kernel indexes of it is found again by the next act or look.
  const maps = broughtMaps.get(policy) ?? new WeakMap<readonly BroughtThing[], VisitorMap>();
  broughtMaps.set(policy, maps);
  const map = maps.get(brought) ?? mapWithBrought(policy, brought);
  maps.set(brought, map);
  return map;
}

const broughtMaps = new WeakMap<VisitorMap, WeakMap<readonly BroughtThing[], VisitorMap>>();

function mapWithBrought(policy: VisitorMap, brought: readonly BroughtThing[]): VisitorMap {
  return { ...policy, brought: brought.map((thing) => broughtItem(policy.bringing, thing)) };
}
