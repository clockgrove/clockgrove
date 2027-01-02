import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import {
  borneBy,
  characterHolder,
  compareUtf16,
  deliverObject,
  findEntity,
  giftFact,
  heldForSomeone,
  SPATIAL_MAX_TIME,
} from "@clockgrove/domain";
import {
  actingHolder,
  afterBar,
  type MobilityAction,
  recordDiscovery,
  simulationTimeMs,
} from "@clockgrove/kernel";
import { heldBy, refused } from "../act.js";
import { holderFacts, passingFacts } from "../bodies.js";
import { withoutConfirmation } from "../confirming.js";
import { damageReceipt } from "../damage.js";
import { recoverActs } from "../deeds.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY } from "../events.js";
import { replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { answerGift, applyGift, offerGift, outgoingGifts, type Reply, replies } from "../gifts.js";
import { actorHolding, type MobilityPayload, moveThing, replayMobility } from "../mobility.js";
import { already, giftTakers, movable, offer, offersFrom } from "../offers.js";
import { actionOf, holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import { tooTired, worked } from "../working.js";

type CarryingAction = Extract<MobilityAction, { kind: "pickup" | "drop" | "give" }>;

declare module "../family.js" {
  interface VisitorFamilies {
    carrying: { readonly action: CarryingAction | Reply };
  }
}

function decodeCarrying(value: unknown): CarryingAction | Reply {
  if (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    typeof value.giftId === "string" &&
    (value.kind === "accept-gift" ||
      value.kind === "decline-gift" ||
      value.kind === "withdraw-gift")
  )
    return { kind: value.kind, giftId: value.giftId };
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
  events: [VISITOR_MOBILITY, VISITOR_COMMONS],
  perceived: true,
  checksGuards: true,
  decode: ({ payload, installed }) =>
    installed.spaceDefinitions && holdsOnly(withoutConfirmation(payload), "action")
      ? joined({ action: decodeCarrying(payload.action) })
      : undefined,
  offers: offersFrom((scene) => {
    const { perceived: things, policy, act } = scene;
    const { mobility } = policy;
    if (!mobility || !act.installed.spaceDefinitions) return [];
    const takers = giftTakers(scene);
    const shared = scene.words ? borneBy(act.state, actingHolder(act), act.spaceId) : undefined;
    const sent = scene.words ? outgoingGifts(scene) : undefined;
    return [
      ...replies(scene),
      ...things.flatMap(({ id, name, held, loose, entity }) => {
        const carry = (kind: "pickup" | "drop", says: string) =>
          offer({ kind, objectId: id }, `${says} ${name}`, VISITOR_MOBILITY, {
            action: { kind, objectId: id },
          });
        const pickup =
          scene.words && held
            ? [
                already(
                  { kind: "pickup", objectId: id },
                  `pick up ${name}`,
                  VISITOR_MOBILITY,
                  "You are already carrying that.",
                ),
              ]
            : [];
        if (held && heldForSomeone(act.state, entity.objectId))
          return [carry("drop", "put down"), ...pickup];
        if (held)
          return [
            carry("drop", "put down"),
            ...pickup,
            ...takers.flatMap(({ id: to, name: who, recipient }) => {
              const give = { kind: "give", objectId: id, to };
              const says = `give ${name} to ${who}`;
              const listed = offer(give, says, VISITOR_MOBILITY, {
                action: { kind: "give", objectId: id, recipient },
              });
              if (!sent || recipient.kind !== "persona") return [listed];
              if (sent.get(to) === entity.objectId)
                return [
                  already(give, says, VISITOR_MOBILITY, "You have already offered them that gift."),
                ];
              return [
                listed,
                already(
                  { kind: "withdraw-gift", personId: to, objectId: id },
                  `withdraw the offer of ${name} to ${who}`,
                  VISITOR_MOBILITY,
                  "You have not offered them that gift.",
                ),
              ];
            }),
          ];
        return loose && movable(policy, entity)
          ? [
              {
                ...carry("pickup", "pick up"),
                suggestion: true as const,
                hint: "take the thing so it is carried with you",
              },
              ...(scene.words && shared?.objectId !== entity.objectId
                ? [
                    already(
                      { kind: "drop", objectId: id },
                      `put down ${name}`,
                      VISITOR_MOBILITY,
                      "You are not carrying that.",
                    ),
                  ]
                : []),
            ]
          : [];
      }),
    ];
  }),

  // A gift reads both visitors and the full load, including contents.
  // A lost support can affect another room.
  reads({ payload }, { world, policy }) {
    const kind = actionOf(payload)?.kind;
    if (
      kind === "give" ||
      kind === "accept-gift" ||
      kind === "withdraw-gift" ||
      kind === "decline-gift"
    )
      return undefined;
    return (kind === "pickup" && policy.games?.some((game) => game.players.max > 1)) ||
      world.structure
      ? undefined
      : { named: textsIn(payload) };
  },
  run(act, { action }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    if ("giftId" in action) return answerGift(act, held, action);
    const character =
      action.kind === "give" && action.recipient.kind === "character"
        ? action.recipient.objectId
        : undefined;
    const found = findOperands(act, action.objectId, character);
    if (!found.ok) return refused(found);
    if (action.kind === "give" && action.recipient.kind === "persona")
      return offerGift(act, held, { ...action, objectId: found.first });
    const person = actingHolder(act);
    const lifts = action.kind === "pickup";
    const tired = lifts && tooTired(act, person);
    if (tired) return tired;
    return moveThing(lifts ? worked(act, person) : act, held, {
      ...action,
      objectId: found.first,
      ...(found.other && { recipient: { kind: "character", objectId: found.other } }),
    } as CarryingAction);
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) => replayFact(state, payload, giftFact, applyGift),
    [VISITOR_MOBILITY]: replayMobility,
  },
  // For every family that records a move.
  receipt: damageReceipt,
  recover: recoverActs,
  facts: {
    [VISITOR_MOBILITY](state, { payload }) {
      const action = decodeCarrying(actionOf(payload));
      if ("giftId" in action) throw new TypeError("Gift answer cannot move a thing");
      if (
        action.kind === "drop" &&
        !findEntity(state.entities, action.objectId) &&
        (payload as { damage?: unknown }).damage
      )
        return state;
      const holder =
        action.kind === "drop"
          ? null
          : action.kind === "give"
            ? action.recipient
            : actorHolding(payload);
      const {
        learnedBy,
        recallWitnesses: witnesses,
        seenInside,
        leftOnDeparture,
      } = payload as MobilityPayload;
      const { dropWatchers, spaceId, simulationTime } = payload as MobilityPayload;
      if (action.kind === "drop" && dropWatchers?.length) {
        const watchers = new Map(dropWatchers.map((watcher) => [watcher.actorId, watcher]));
        const rounds = [...(state.residentRounds ?? [])];
        const entities = state.entities.map((actor) => {
          const watcher = watchers.get(actor.objectId);
          if (watcher === undefined) return actor;
          const site = actor.dropSite?.spaceId === spaceId ? actor.dropSite : undefined;
          if (site?.learnedAt !== undefined) return actor;
          const sightings = (site?.sightings ?? 0) + 1;
          const learned = sightings >= watcher.threshold;
          // A newly learned inspection can be the only work due while the place sleeps.
          if (learned && !rounds.some((row) => row.actorId === actor.objectId)) {
            const first = BigInt(simulationTime) + BigInt(watcher.intervalMs);
            if (first <= SPATIAL_MAX_TIME)
              rounds.push({ actorId: actor.objectId, index: 0, nextAt: simulationTimeMs(first) });
          }
          return {
            ...actor,
            dropSite: { spaceId, sightings, ...(learned && { learnedAt: simulationTime }) },
          };
        });
        state = {
          ...state,
          entities,
          ...(rounds.length !== (state.residentRounds?.length ?? 0) && {
            residentRounds: rounds.sort((a, b) => compareUtf16(a.actorId, b.actorId)),
          }),
        };
      }
      const { asked } = payload as MobilityPayload;
      // An asked pickup is recorded as a gift to the character doing the picking up.
      if (action.kind === "give" && !action.hold && state.deliveries)
        state = deliverObject(
          state,
          asked ? characterHolder(asked) : actorHolding(payload),
          action.recipient,
          action.objectId,
        );
      const passed = passingFacts(
        holderFacts(state, action.objectId, holder, {
          gift: action.kind === "give" && !!learnedBy,
          ...(action.kind === "drop" && leftOnDeparture && { leftOnDeparture }),
          witnesses,
          seenInside,
        }),
        payload,
      );
      const { offered, keptPromise } = payload as MobilityPayload;
      if (keptPromise && action.kind === "give" && action.recipient.kind === "character")
        return {
          ...passed,
          keptPromises: [...(passed.keptPromises ?? []), action.recipient.objectId].sort(),
        };
      if (offered) return applyGift(passed, { kind: "gift", action: "offer", gift: offered });
      const next = learnedBy ? recordDiscovery(passed, learnedBy, action.objectId) : passed;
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
