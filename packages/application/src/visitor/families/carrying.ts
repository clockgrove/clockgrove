import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import type { MobilityAction } from "@clockgrove/kernel";
import { heldBy, refused } from "../act.js";
import { holderFacts } from "../bodies.js";
import { VISITOR_MOBILITY } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { actorHolding, moveThing, replayMobility } from "../mobility.js";
import { movableKinds, offer } from "../offers.js";
import { actionOf, holdsOnly, isRecord, joined, textsIn } from "../reading.js";

type CarryingAction = Extract<MobilityAction, { kind: "pickup" | "drop" | "give" }>;

declare module "../family.js" {
  interface VisitorFamilies {
    carrying: { readonly action: CarryingAction };
  }
}

function decodeCarrying(value: unknown): CarryingAction {
  if (isRecord(value) && "kind" in value && "objectId" in value) {
    const objectId = decodeOpaqueId(value.objectId, "ObjectId");
    const { kind, recipient: r } = value;
    const length = Object.keys(value).length;
    if ((kind === "pickup" || kind === "drop") && length === 2) return { kind, objectId };
    if (kind === "give" && length === 3 && isRecord(r) && Object.keys(r).length === 2) {
      if (r.kind === "persona" && "personaId" in r)
        return {
          kind,
          objectId,
          recipient: { kind: r.kind, personaId: decodeOpaqueId(r.personaId, "WorldPersonaId") },
        };
      if (r.kind === "character" && "objectId" in r)
        return {
          kind,
          objectId,
          recipient: { kind: r.kind, objectId: decodeOpaqueId(r.objectId, "ObjectId") },
        };
    }
  }
  throw new ContractDecodeError("command.payload", "expected a visitor mobility action");
}

export const carryingFamily: VisitorFamily<"carrying"> = {
  id: "carrying",
  // Last of the families that share its command: an action none of them knows is refused as one of its.
  order: 1,
  commands: [VISITOR_MOBILITY],
  events: [VISITOR_MOBILITY],
  decode: ({ payload, installed }) =>
    installed.spaceDefinitions && holdsOnly(payload, "action")
      ? joined({ action: decodeCarrying(payload.action) })
      : undefined,
  offers({ things, people, policy, act }) {
    const { mobility } = policy;
    if (!mobility || !act.installed.spaceDefinitions) return [];
    const movable = movableKinds(policy);
    const takers = [
      ...people.map(({ id, name }) => ({
        id,
        name,
        recipient: { kind: "persona", personaId: id },
      })),
      ...things
        .filter(({ objectId }) => mobility.acceptsGifts.includes(objectId))
        .map(({ id, name }) => ({ id, name, recipient: { kind: "character", objectId: id } })),
    ];
    return things.flatMap(({ id, name, held, loose, entity }) => {
      const carry = (kind: "pickup" | "drop", says: string) =>
        offer({ kind, objectId: id }, `${says} ${name}`, VISITOR_MOBILITY, {
          action: { kind, objectId: id },
        });
      if (held)
        return [
          carry("drop", "put down"),
          ...takers.map((taker) =>
            offer(
              { kind: "give", objectId: id, to: taker.id },
              `give ${name} to ${taker.name}`,
              VISITOR_MOBILITY,
              { action: { kind: "give", objectId: id, recipient: taker.recipient } },
            ),
          ),
        ];
      return loose && movable.has(entity.archetypeId.split("@")[0]!)
        ? [carry("pickup", "pick up")]
        : [];
    });
  },
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, { action }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const character =
      action.kind === "give" && action.recipient.kind === "character"
        ? action.recipient.objectId
        : undefined;
    const found = findOperands(act, action.objectId, character);
    if (!found.ok) return refused(found);
    return moveThing(act, held, {
      ...action,
      objectId: found.first,
      ...(found.other && { recipient: { kind: "character", objectId: found.other } }),
    } as CarryingAction);
  },
  replay: { [VISITOR_MOBILITY]: replayMobility },
  facts: {
    [VISITOR_MOBILITY](state, { payload }) {
      const action = decodeCarrying(actionOf(payload));
      const holder =
        action.kind === "drop"
          ? null
          : action.kind === "give"
            ? action.recipient
            : actorHolding(payload);
      return holderFacts(state, action.objectId, holder);
    },
  },
};
