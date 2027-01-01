import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { createWorldState, type WorldState, withoutThing as without } from "@clockgrove/domain";
import {
  type BroughtPayload,
  type BroughtThing,
  bringThing,
  broughtEntity,
  broughtItem,
  broughtObjectId,
  recallWitnesses,
  type VisitorMap,
  type WithdrawnPayload,
  withdrawThing,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import type { LockedPartitionState } from "../../world-command/types.js";
import { refused } from "../act.js";
import { holderFacts } from "../bodies.js";
import { perceivingActs, type RecordedActs, recoverActs } from "../deeds.js";
import type { VisitorFamily } from "../family.js";
import { display } from "../handling.js";
import { actorHolding } from "../mobility.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, joined, MEDIA_ITEM_ID } from "../reading.js";

export {
  type BringingItem,
  type BroughtKind,
  type BroughtPayload,
  type BroughtThing,
  bringThing,
  broughtNeedsLight,
  broughtObjectId,
  perceivedWords,
  type Withdrawal,
  type WithdrawnPayload,
  withdrawThing,
} from "@clockgrove/kernel";

/** The command that brings a checked photo or recording into the world, and its event. */
export const VISITOR_BRING = "visitor.bring";
export const VISITOR_BROUGHT = "visitor.brought";
/** The command that takes a deleted photo or recording out of the world, and its event. */
export const VISITOR_WITHDRAW = "visitor.withdraw";
export const VISITOR_WITHDRAWN = "visitor.withdrawn";

declare module "../family.js" {
  interface VisitorFamilies {
    bringing:
      | {
          /** The world item, which the player passed, to bring into their hands. */
          readonly bring: { readonly item: string };
        }
      | {
          /** The deleted thing to take out of the world, from wherever its bringer or owner is. */
          readonly withdraw: { readonly thing: ObjectId };
        };
  }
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
  const simulationTime = BigInt(event.simulationTime) as WorldState["simulationTime"];
  return createWorldState({
    ...without({ ...state, simulationTime }, event.objectId),
    revision: state.revision + 1n,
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

/** A withdrawal of `thing` from the locked state, and the event that records it. */
export function withdrawal(
  { brought, withdrawal }: Pick<LockedPartitionState, "brought" | "withdrawal">,
  state: WorldState,
  thing: ObjectId,
) {
  const withdrawn = withdrawThing(state, brought ?? [], thing, withdrawal);
  if (!withdrawn.ok) return withdrawn;
  const { payload, next } = withdrawn;
  return {
    ok: true,
    type: VISITOR_WITHDRAWN,
    payload,
    record: {
      visitorSpaceId: payload.spaceId,
      simulationTime: state.simulationTime,
      changed: next,
    },
  } as const;
}

export const bringingFamily: VisitorFamily<"bringing"> = {
  id: "bringing",
  perceived: [VISITOR_BRING],
  commands: [VISITOR_BRING, VISITOR_WITHDRAW],
  events: [VISITOR_BROUGHT, VISITOR_WITHDRAWN],
  // Taking a deleted thing out needs only what erasing its file and words needed, so a narrowed caller
  // never leaves the thing standing.
  grant: (type) => (type === VISITOR_WITHDRAW ? "runtime:world-observe" : "runtime:world-command"),
  // Check the derived id even if its current holder is in another room.
  reads: ({ type, payload }, { policy }) =>
    type === VISITOR_BRING && typeof payload.item === "string"
      ? {
          named: [broughtObjectId(payload.item)],
          ...(policy.games?.some((game) => game.players.max > 1) && {
            localVisitors: true as const,
          }),
        }
      : undefined,
  decode({ type, payload, installed }) {
    const { item } = payload;
    if (type === VISITOR_BRING)
      return holdsOnly(payload, "item") && typeof item === "string" && MEDIA_ITEM_ID.test(item)
        ? joined({ bring: { item } })
        : undefined;
    if (!holdsOnly(payload, "thing")) return undefined;
    const withdraw = { thing: decodeOpaqueId(payload.thing, "ObjectId") };
    // Deleting takes no place in the world: a bringer who left can still do it.
    const entry = decodeOpaqueId(installed.policy.entrySpaceId, "SpaceId");
    return (anchor) => ({ ok: true, spaceId: anchor ?? entry, transition: null, withdraw });
  },
  // Taking a deleted thing out follows its deletion in the world, never a player's words here.
  offers: offersFrom(({ passed, policy, state }) =>
    passed.flatMap(({ item, kind }) =>
      policy.bringing && !state.entities.some((entity) => entity.objectId === broughtObjectId(item))
        ? [
            offer(
              { kind: "bring", item },
              `bring in the ${kind === "photo" ? "photo" : "recording"} you successfully uploaded`,
              VISITOR_BRING,
              { item },
            ),
          ]
        : [],
    ),
  ),
  run(act, decided) {
    const { locked, state } = act;
    if ("withdraw" in decided) {
      const withdrawn = withdrawal(locked, state, decided.withdraw.thing);
      return withdrawn.ok
        ? act.append(withdrawn.type, withdrawn.payload, withdrawn.record)
        : refused(withdrawn);
    }
    const brought = bringThing(
      act.policy,
      act.installed.spaceDefinitions ?? [],
      state,
      locked.brought ?? [],
      locked.bringing?.item === decided.bring.item ? locked.bringing : undefined,
      act.personaId,
      act.spaceId,
    );
    if (!brought.ok) return refused(brought);
    const { payload, next } = brought;
    const witnesses = recallWitnesses(
      withBrought(act.policy, [payload]),
      { ...act.current, state: next },
      act,
      { kind: "pickup", objectId: payload.objectId },
    );
    // The receipt names the new thing, so the player can carry, hide, put down or give it.
    const name = broughtItem(act.policy.bringing, payload).name;
    const acts = display(act, {
      act: "brought out",
      thing: name,
    });
    return perceivingActs(
      act,
      act.append(
        VISITOR_BROUGHT,
        { ...payload, ...acts, ...(witnesses && { recallWitnesses: witnesses }) },
        {
          changed: next,
          receipt: { brought: payload.objectId, actText: `You brought out ${name}.` },
        },
      ),
      next,
    );
  },
  recover: recoverActs,
  receipt: broughtReceipt,
  replay: { [VISITOR_BROUGHT]: replayBrought, [VISITOR_WITHDRAWN]: replayWithdrawn },
  facts: {
    // A brought thing starts in its bringer's hands.
    [VISITOR_BROUGHT]: (state, { payload }) =>
      holderFacts(
        state,
        decodeOpaqueId((payload as BroughtPayload).objectId, "ObjectId"),
        actorHolding(payload),
        { witnesses: (payload as BroughtPayload).recallWitnesses },
      ),
  },
};

export function broughtReceipt(event: import("../../journal-reader.js").StoredEvent) {
  if (event.type !== VISITOR_BROUGHT) return event;
  const {
    handling,
    exchange,
    recallWitnesses: _witnesses,
    ...payload
  } = event.payload as BroughtPayload & RecordedActs;
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}
