import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import { findEntity, personaHolder } from "@clockgrove/domain";
import { afterBar, type MobilityAction, recallChoices } from "@clockgrove/kernel";
import { heldBy, refused } from "../act.js";
import { holderFacts, passingFacts } from "../bodies.js";
import { damageReceipt } from "../damage.js";
import { recoverActs } from "../deeds.js";
import { VISITOR_MOBILITY } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { actorHolding, type MobilityPayload, moveThing, replayMobility } from "../mobility.js";
import { giftTakers, movableKinds, offer } from "../offers.js";
import { actionOf, holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import { tooTired, worked } from "../working.js";

type CarryingAction = Extract<MobilityAction, { kind: "pickup" | "drop" | "give" | "recall" }>;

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
    if ((kind === "pickup" || kind === "drop" || kind === "recall") && length === 2)
      return { kind, objectId };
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
  perceived: true,
  decode: ({ payload, installed }) =>
    installed.spaceDefinitions && holdsOnly(payload, "action")
      ? joined({ action: decodeCarrying(payload.action) })
      : undefined,
  offers(scene) {
    const { things, policy, act } = scene;
    const { mobility } = policy;
    if (!mobility || !act.installed.spaceDefinitions) return [];
    const movable = movableKinds(policy);
    const takers = giftTakers(scene);
    const local = things.flatMap(({ id, name, held, loose, entity }) => {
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
      return loose && (entity.damage?.piece || movable.has(entity.archetypeId.split("@")[0]!))
        ? [carry("pickup", "pick up")]
        : [];
    });
    return local.concat(
      recallChoices(policy, act.state, act).map(({ id, name }) => {
        const action = { kind: "recall", objectId: id };
        return offer(action, `call ${name} back`, VISITOR_MOBILITY, { action });
      }),
    );
  },

  // Pickup witnesses and the other end of a recall can be outside the
  // narrow inventory read. A lost support can also affect another room.
  reads({ payload }, { world, policy }) {
    const kind = actionOf(payload)?.kind;
    return kind === "recall" ||
      ((kind === "pickup" || kind === "give") &&
        policy.games?.some((game) => game.players.max > 1)) ||
      (world.structure && kind !== "give")
      ? undefined
      : { named: textsIn(payload) };
  },
  run(act, { action }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    if (action.kind === "recall") {
      const thing = recallChoices(act.policy, act.state, act).find(
        (item) => item.id === action.objectId,
      );
      return thing
        ? moveThing(act, held, { kind: "recall", objectId: thing.objectId })
        : refused({ code: "not-held", reason: "You cannot call that back here." });
    }
    const character =
      action.kind === "give" && action.recipient.kind === "character"
        ? action.recipient.objectId
        : undefined;
    const found = findOperands(act, action.objectId, character);
    if (!found.ok) return refused(found);
    const person = personaHolder(act.personaId);
    const lifts = action.kind === "pickup";
    const tired = lifts && tooTired(act, person);
    if (tired) return tired;
    return moveThing(lifts ? worked(act, person) : act, held, {
      ...action,
      objectId: found.first,
      ...(found.other && { recipient: { kind: "character", objectId: found.other } }),
    } as CarryingAction);
  },
  replay: { [VISITOR_MOBILITY]: replayMobility },
  // For every family that records a move.
  receipt: damageReceipt,
  recover: recoverActs,
  facts: {
    [VISITOR_MOBILITY](state, { payload }) {
      const action = decodeCarrying(actionOf(payload));
      if (
        action.kind === "drop" &&
        !findEntity(state.entities, action.objectId) &&
        (payload as { damage?: unknown }).damage
      )
        return state;
      const holder =
        action.kind === "drop" || action.kind === "recall"
          ? null
          : action.kind === "give"
            ? action.recipient
            : actorHolding(payload);
      const record = (payload as MobilityPayload).recall;
      const thing = findEntity(state.entities, action.objectId);
      if (thing && (record || thing.recall)) {
        const prior = record ?? thing.recall!;
        const { carrier: _, ...base } = prior;
        const recall =
          action.kind === "recall"
            ? base
            : action.kind === "give" && action.recipient.kind === "persona"
              ? { ...base, carrier: action.recipient.personaId }
              : prior;
        state = {
          ...state,
          entities: state.entities.map((e) => (e === thing ? { ...e, recall } : e)),
        };
      }
      const next = passingFacts(holderFacts(state, action.objectId, holder), payload);
      if (action.kind !== "drop" || !isRecord(payload) || typeof payload.spaceId !== "string")
        return next;
      if (typeof payload.barTarget === "string")
        return afterBar(next, {
          objectId: action.objectId,
          targetId: payload.barTarget,
          spaceId: payload.spaceId,
        });
      if (typeof payload.bracedAt !== "string") return next;
      const { latches = {}, braces = [] } = next.fastenings ?? {};
      return {
        ...next,
        fastenings: {
          ...next.fastenings,
          latches,
          braces: [
            ...braces,
            {
              objectId: action.objectId,
              spaceId: payload.spaceId,
              exit: payload.bracedAt,
              ...(isRecord(payload.support) &&
                typeof payload.support.spanMm === "number" &&
                typeof payload.support.bears === "number" && {
                  support: { spanMm: payload.support.spanMm, bears: payload.support.bears },
                }),
            },
          ],
        },
      };
    },
  },
};
