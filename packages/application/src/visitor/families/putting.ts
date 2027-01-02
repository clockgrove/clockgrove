import { decodeOpaqueId } from "@clockgrove/contracts";
import { deliverObject } from "@clockgrove/domain";
import { actingHolder, isAsh, type MobilityAction, recordDiscovery } from "@clockgrove/kernel";
import { heldBy, refused } from "../act.js";
import { holderFacts } from "../bodies.js";
import { withoutConfirmation } from "../confirming.js";
import { VISITOR_MOBILITY } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { actorHolding, type MobilityPayload, moveThing, replayMobility } from "../mobility.js";
import { already, type Named, offer, offersFrom } from "../offers.js";
import { actionOf, holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import { tooTired, worked } from "../working.js";

type PuttingAction = Extract<MobilityAction, { kind: "placeInContainer" | "removeFromContainer" }>;

declare module "../family.js" {
  interface VisitorFamilies {
    putting: { readonly action: PuttingAction };
  }
}

/** Putting a thing into another, or taking it out. Any other action is not this family's. */
function decodePutting(value: unknown): PuttingAction | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 3 ||
    !("objectId" in value) ||
    !("containerId" in value)
  )
    return undefined;
  const { kind } = value;
  if (kind !== "placeInContainer" && kind !== "removeFromContainer") return undefined;
  return {
    kind,
    objectId: decodeOpaqueId(value.objectId, "ObjectId"),
    containerId: decodeOpaqueId(value.containerId, "ObjectId"),
  };
}

export const puttingFamily: VisitorFamily<"putting"> = {
  id: "putting",
  commands: [VISITOR_MOBILITY],
  events: [VISITOR_MOBILITY],
  perceived: true,
  checksGuards: true,
  decode({ payload, installed }) {
    if (!installed.spaceDefinitions || !holdsOnly(withoutConfirmation(payload), "action"))
      return undefined;
    const action = decodePutting(payload.action);
    return action && joined({ action });
  },
  offers: offersFrom(({ things, policy: { mobility }, act, words }) => {
    if (!mobility || !act.installed.spaceDefinitions) return [];
    const put = (kind: PuttingAction["kind"], thing: Named, container: Named) =>
      offer(
        {
          kind: kind === "placeInContainer" ? "put" : "take-out",
          objectId: thing.id,
          containerId: container.id,
        },
        `${kind === "placeInContainer" ? "put" : "take"} ${thing.name} ${kind === "placeInContainer" ? "into" : "out of"} ${container.name}`,
        VISITOR_MOBILITY,
        { action: { kind, objectId: thing.id, containerId: container.id } },
      );
    return things.flatMap((container) =>
      !isAsh(act.state, container.objectId) &&
      mobility.archetypes.some(
        (kind) => kind.container && kind.id === container.entity.archetypeId.split("@")[0],
      )
        ? things.flatMap((thing) => {
            if (thing === container) return [];
            if (!thing.held && thing.entity.containment?.containerId !== container.objectId)
              return [];
            const choice = put(
              thing.held ? "placeInContainer" : "removeFromContainer",
              thing,
              container,
            );
            if (!words) return [choice];
            const other = put(
              thing.held ? "removeFromContainer" : "placeInContainer",
              thing,
              container,
            );
            return [
              choice,
              already(
                other.act,
                other.says,
                other.type,
                thing.held ? "It is not in there." : "It is already in there.",
              ),
            ];
          })
        : [],
    );
  }),

  // A lost support can affect another room.
  reads({ payload }, { world, policy }) {
    return world.structure || policy.games?.some((game) => game.players.max > 1)
      ? undefined
      : { named: textsIn(payload) };
  },
  run(act, { action }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const found = findOperands(act, action.objectId, action.containerId);
    if (!found.ok) return refused(found);
    const person = actingHolder(act);
    const tired = tooTired(act, person);
    if (tired) return tired;
    return moveThing(worked(act, person), held, {
      ...action,
      objectId: found.first,
      containerId: found.other!,
    });
  },
  replay: { [VISITOR_MOBILITY]: replayMobility },
  facts: {
    [VISITOR_MOBILITY](state, { payload }) {
      const action = decodePutting(actionOf(payload));
      if (!action) return;
      if (action.kind === "placeInContainer" && state.deliveries)
        state = deliverObject(
          state,
          actorHolding(payload),
          { storeId: action.containerId },
          action.objectId,
        );
      const next = holderFacts(
        state,
        action.objectId,
        action.kind === "placeInContainer" ? null : actorHolding(payload),
        {
          ...(action.kind === "placeInContainer"
            ? { put: true, by: actorHolding(payload) }
            : { fromContainer: action.containerId }),
          witnesses: (payload as MobilityPayload).recallWitnesses,
          seenInside: (payload as MobilityPayload).seenInside,
        },
      );
      const { learnedBy } = payload as MobilityPayload;
      return learnedBy ? recordDiscovery(next, learnedBy, action.objectId) : next;
    },
  },
};
