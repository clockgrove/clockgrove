import {
  amountsDisagreement,
  type BoundaryExchangePayload,
  type ContainmentPayload,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { makeScope, type Scope, settleScope, thingsScope } from "../scopes.js";
import type { WorldActs } from "./acts.js";
import {
  divideAmount,
  joinAmounts,
  makeAmount,
  passAmountPath,
  settleAmount,
  singleOut,
} from "./amount-rules.js";
import { executing } from "./executing.js";
import { active, heldBy } from "./things.js";

/** One who makes something: an actor awake in the world, acting for itself. */
function maker(state: WorldState, actorId: string) {
  const actor = state.entities.find((entry) => entry.objectId === actorId);
  return actor?.actor !== undefined && active(actor) && actor.movement?.status !== "active"
    ? actor
    : undefined;
}

/** What each command on amounts comes to, or why it may not be. */
function ruled(policy: WorldBehaviorPolicy, state: WorldState, type: string, payload: unknown) {
  switch (type) {
    case "amount.divide":
      return divideAmount(policy, state, payload as ContainmentPayload<"amount.divide">);
    case "amount.single":
      return singleOut(policy, state, (payload as ContainmentPayload<"amount.single">).objectId);
    case "amount.join":
      return joinAmounts(policy, state, payload as ContainmentPayload<"amount.join">);
    case "amount.settle":
      return settleAmount(state, payload as ContainmentPayload<"amount.settle">);
    case "amount.make": {
      const { fromObjectIds, intoObjectId, ...make } = payload as ContainmentPayload<"amount.make">;
      const refuse = (path: string) => ({ ok: false, path, reason: "" }) as const;
      const actor = maker(state, make.actorId);
      if (actor === undefined) return refuse("payload.actorId");
      // At hand: carried, or lying loose in the same place.
      const atHand = (id: string) => {
        const thing =
          heldBy(state, id, actor.objectId) ?? state.entities.find((each) => each.objectId === id);
        return thing !== undefined &&
          active(thing) &&
          thing.spaceId === actor.spaceId &&
          (thing.containment?.containerId === undefined ||
            heldBy(state, id, actor.objectId) !== undefined)
          ? thing
          : undefined;
      };
      const sources = fromObjectIds.map(atHand);
      const missing = sources.indexOf(undefined);
      if (missing >= 0) return refuse(`payload.fromObjectIds.${missing}`);
      const into = intoObjectId === undefined ? undefined : atHand(intoObjectId);
      if (intoObjectId !== undefined && into === undefined) return refuse("payload.intoObjectId");
      return makeAmount(policy, state, {
        ...make,
        sources: sources.flatMap((source) => source ?? []),
        into,
      });
    }
    default:
      return undefined;
  }
}

const act = (scope: Scope, emits: string) =>
  ({
    scope,
    emits: [emits],
    bringsDecisionsForward: true,
    run: ({ input, state, type, payload, emit }) => {
      const result = ruled(input.pack.pack.policy, state, type, payload);
      if (!result?.ok) throw new RangeError(`${type} was not checked`);
      emit(result.change);
    },
  }) satisfies WorldActs["acts"][keyof WorldActs["acts"]];

export const amountActs: WorldActs = {
  refuses: (state, policy, type, payload) => {
    if (type !== "amount.make") return undefined;
    const result = ruled(policy, state, type, payload);
    return result && !result.ok ? result.path : undefined;
  },
  acts: {
    "amount.divide": act(thingsScope("objectId"), "amount.divided"),
    "amount.single": act(thingsScope("objectId"), "amount.divided"),
    "amount.join": act(thingsScope("fromObjectId", "toObjectId"), "amount.joined"),
    "amount.make": act(makeScope, "amount.made"),
    "amount.settle": act(settleScope, "amount.settled"),
  },
  checks: [
    {
      order: 300,
      register: ({ preconditions, invariants }) => [
        preconditions.register({
          name: "amounts.state-matches-policy",
          version: 1,
          readsPolicy: true,
          check: ({ state, input }) => amountsDisagreement(input.pack.pack.policy, state),
        }),
        invariants.register({
          name: "amounts.state-matches-policy",
          version: 1,
          readsPolicy: true,
          check: ({ state }) =>
            executing.policy === undefined
              ? undefined
              : amountsDisagreement(executing.policy, state),
        }),
      ],
    },
    // Only the world's clock takes a declared rule's turn: a process of the pack, at its own time.
    {
      order: 310,
      register: ({ registerPre }) =>
        registerPre("amount.declared-turn", ({ state, payload, input, command }) => {
          if (command.type !== "amount.settle") return undefined;
          const { principalId, effectiveActorId } = input.attribution;
          const process = input.pack.pack.policy.processes?.find(
            ({ id }) => effectiveActorId === `process:${id}`,
          );
          return process !== undefined &&
            process.principalId === principalId &&
            process.command.type === "amount.settle" &&
            canonicalSerialize(process.command.payload) === canonicalSerialize(payload) &&
            state.processes?.find(({ processId }) => processId === process.id)?.nextAt ===
              state.simulationTime
            ? undefined
            : "attribution.effectiveActorId";
        }),
    },
    {
      order: 320,
      register: ({ registerPre }) =>
        registerPre("amount.maker", ({ payload, input, command }) =>
          command.type === "amount.make" &&
          (payload as ContainmentPayload<"amount.make">).actorId !==
            input.attribution.effectiveActorId
            ? "attribution.effectiveActorId"
            : undefined,
        ),
    },
    {
      order: 330,
      register: ({ registerPre }) =>
        registerPre("amount.rule", ({ state, payload, input, command }) => {
          const result = ruled(input.pack.pack.policy, state, command.type, payload);
          return result === undefined || result.ok ? undefined : result.path;
        }),
    },
    {
      order: 340,
      register: ({ registerPre }) =>
        registerPre("amount.passes-whole-units", ({ state, payload, input, command }) => {
          const { policy } = input.pack.pack;
          switch (command.type) {
            case "resource.transfer":
            case "object.give": {
              const p = payload as ContainmentPayload<"resource.transfer">;
              return passAmountPath(
                policy,
                state,
                { from: p.fromObjectId, to: p.toObjectId, quantity: p.quantity },
                {
                  from: "payload.fromObjectId",
                  to: "payload.toObjectId",
                  quantity: "payload.quantity",
                },
              );
            }
            case "resource.consume": {
              const p = payload as ContainmentPayload<"resource.consume">;
              const holder = state.entities.find((each) => each.objectId === p.objectId);
              // A group that acts keeps one to act; its last is lost by dying, not by being used up.
              return holder?.actor !== undefined &&
                policy.amounts?.kinds.some(({ kind }) => kind === p.kind) &&
                holder.resource?.quantity === p.quantity
                ? "payload.quantity"
                : undefined;
            }
            case "purchase.grant": {
              const { objectId, quantity } = payload as ContainmentPayload<"purchase.grant">;
              return passAmountPath(
                policy,
                state,
                { to: objectId, quantity },
                { from: "payload.objectId", to: "payload.objectId", quantity: "payload.quantity" },
              );
            }
            default:
              return undefined;
          }
        }),
    },
  ],
};

/** The path at which a declared kind may not cross a boundary, else undefined. */
export function boundaryAmountPath(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  { direction, objectId, paymentObjectId, quantity }: BoundaryExchangePayload,
  price: number,
): string | undefined {
  const crossed = direction === "import" ? { to: objectId } : { from: objectId };
  const fields = {
    from: "payload.objectId",
    to: "payload.objectId",
    quantity: "payload.quantity",
  } as const;
  return (
    passAmountPath(policy, state, { ...crossed, quantity }, fields) ??
    (paymentObjectId === undefined
      ? undefined
      : passAmountPath(
          policy,
          state,
          { to: paymentObjectId, quantity: price },
          { ...fields, to: "payload.paymentObjectId" },
        ))
  );
}
