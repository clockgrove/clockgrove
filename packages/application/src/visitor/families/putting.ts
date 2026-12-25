import { decodeOpaqueId } from "@clockgrove/contracts";
import type { MobilityAction } from "@clockgrove/kernel";
import { heldBy, refused } from "../act.js";
import { holderFacts } from "../bodies.js";
import { VISITOR_MOBILITY } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { actorHolding, moveThing, replayMobility } from "../mobility.js";
import { actionOf, holdsOnly, isRecord, joined, textsIn } from "../reading.js";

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
  decode({ payload, installed }) {
    if (!installed.spaceDefinitions || !holdsOnly(payload, "action")) return undefined;
    const action = decodePutting(payload.action);
    return action && joined({ action });
  },
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, { action }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const found = findOperands(act, action.objectId, action.containerId);
    if (!found.ok) return refused(found);
    return moveThing(act, held, {
      ...action,
      objectId: found.first,
      containerId: found.other!,
    });
  },
  replay: { [VISITOR_MOBILITY]: replayMobility },
  facts: {
    [VISITOR_MOBILITY](state, { payload }) {
      const action = decodePutting(actionOf(payload));
      return (
        action &&
        holderFacts(
          state,
          action.objectId,
          action.kind === "placeInContainer" ? null : actorHolding(payload),
        )
      );
    },
  },
};
