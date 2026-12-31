import type { ObjectId } from "@clockgrove/contracts";
import {
  type BoundaryExchange,
  type BoundaryExchangePayload,
  boundaryExchangeDisagreement,
  CONTAINMENT_PAYLOAD_SCHEMAS,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { reduceOnce } from "../reducers/world.js";
import { thingsScope } from "../scopes.js";
import type { WorldActs } from "./acts.js";
import { boundaryAmountPath } from "./amounts.js";
import { withoutVersion } from "./events.js";
import { executing } from "./executing.js";
import type { WorldSemanticEvent } from "./input.js";
import { active, heldBy } from "./things.js";

export function boundaryExchangeRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  payload: BoundaryExchangePayload,
  effectiveActorId: string | undefined,
): string | undefined {
  if (!CONTAINMENT_PAYLOAD_SCHEMAS["boundary.exchange"].safeParse(payload).success)
    return "payload";
  const source = policy.boundaryExchanges?.find((entry) => entry.id === payload.boundaryId);
  if (source === undefined) return "payload.boundaryId";
  const actor = state.entities.find((entry) => entry.objectId === payload.actorId);
  if (
    actor === undefined ||
    actor.actor === undefined ||
    !active(actor) ||
    actor.containment?.containerId !== undefined ||
    !source.actorIds.includes(payload.actorId) ||
    actor.movement?.status === "active"
  )
    return "payload.actorId";
  if (effectiveActorId !== payload.actorId) return "attribution.effectiveActorId";
  const holder = state.entities.find((entry) => entry.objectId === payload.objectId);
  if (holder === undefined || !active(holder) || holder.spaceId !== actor.spaceId)
    return "payload.objectId";
  let ancestor: WorldEntity | undefined = holder;
  const seen = new Set<string>();
  while (
    ancestor !== undefined &&
    ancestor.objectId !== actor.objectId &&
    !seen.has(ancestor.objectId)
  ) {
    if (!active(ancestor)) return "payload.objectId";
    seen.add(ancestor.objectId);
    ancestor = state.entities.find(
      (entry) => entry.objectId === ancestor!.containment?.containerId,
    );
  }
  if (ancestor?.objectId !== actor.objectId) return "payload.objectId";
  if (source.kind !== payload.kind || holder.resource?.kind !== payload.kind) return "payload.kind";
  const cursor = state.boundaryExchanges?.find((entry) => entry.boundaryId === source.id);
  const remaining =
    payload.direction === "import" ? cursor?.supplyRemaining : cursor?.absorbRemaining;
  if (remaining === undefined || remaining < payload.quantity) return "payload.quantity";
  if (payload.direction === "export" && holder.resource.quantity < payload.quantity)
    return "payload.quantity";
  if (payload.direction === "import") {
    if (!Number.isSafeInteger(holder.resource.quantity + payload.quantity))
      return "payload.quantity";
    if (
      holder.resource.quantity > 0 &&
      state.ecology?.perishables.some((entry) => entry.objectId === holder.objectId)
    )
      return "payload.objectId";
  }
  const payment = payload.direction === "export" ? source.payment : undefined;
  const price = payload.quantity * (payment?.perUnit ?? 1);
  const amount = boundaryAmountPath(state, policy, payload, price);
  if (amount !== undefined) return amount;
  if ((payload.paymentObjectId !== undefined) !== (payment !== undefined))
    return "payload.paymentObjectId";
  if (payment === undefined) return undefined;
  const purse = heldBy(state, payload.paymentObjectId!, actor.objectId);
  if (
    purse === undefined ||
    purse === holder ||
    purse.resource?.kind !== payment.kind ||
    (purse.resource.quantity > 0 &&
      state.ecology?.perishables.some((entry) => entry.objectId === purse.objectId))
  )
    return "payload.paymentObjectId";
  return Number.isSafeInteger(price) &&
    Number.isSafeInteger(purse.resource.quantity + price) &&
    (cursor?.purseRemaining ?? 0) >= price
    ? undefined
    : "payload.quantity";
}
/** The `resource.boundary-paid@1` payload of an export to a paying boundary. */
export function boundaryPayment(
  state: WorldState,
  source: BoundaryExchange,
  payload: BoundaryExchangePayload,
  paymentObjectId: string,
) {
  const quantity = payload.quantity * source.payment!.perUnit;
  const cursor = state.boundaryExchanges?.find((entry) => entry.boundaryId === source.id);
  return {
    boundaryId: source.id,
    boundaryName: source.name,
    actorId: payload.actorId as ObjectId,
    objectId: paymentObjectId as ObjectId,
    kind: source.payment!.kind,
    quantity,
    purseRemaining: (cursor?.purseRemaining ?? 0) - quantity,
  };
}

export function boundaryJournalDisagreement(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
  commandPayload: unknown,
): string | undefined {
  const crossing = (event: WorldSemanticEvent) =>
    event.type === "boundary.departed" ||
    event.type === "boundary.returned" ||
    event.type === "resource.boundary-exchanged" ||
    event.type === "resource.boundary-paid";
  if (
    initial.boundaryExchanges === undefined &&
    final.boundaryExchanges === undefined &&
    !events.some(crossing)
  )
    return undefined;
  if (executing.policy === undefined) {
    if (events.some(crossing)) return "events";
    return canonicalSerialize(initial.boundaryExchanges ?? null) ===
      canonicalSerialize(final.boundaryExchanges ?? null)
      ? undefined
      : "state.boundaryExchanges";
  }
  const mismatch = boundaryExchangeDisagreement(executing.policy, final);
  if (mismatch !== undefined) return mismatch;
  const command = commandPayload as { boundaryId?: string; paymentObjectId?: string } | null;
  if (
    command?.boundaryId !== undefined &&
    events.length !== (command.paymentObjectId === undefined ? 3 : 4)
  )
    return "events";
  // Only a crossing changes the ledger, so a day without one needs no replay.
  if (!events.some(crossing))
    return canonicalSerialize(initial.boundaryExchanges ?? null) ===
      canonicalSerialize(final.boundaryExchanges ?? null)
      ? undefined
      : "state.boundaryExchanges";
  let state = initial;
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    if (event.type === "boundary.departed") {
      if (event.simulationTime !== state.simulationTime) return `events[${index}].simulationTime`;
      const exchange = events[index + 1];
      const paid = events[index + 2]?.type === "resource.boundary-paid" ? events[index + 2]! : null;
      const returned = events[index + (paid === null ? 2 : 3)];
      if (
        exchange?.type !== "resource.boundary-exchanged" ||
        returned?.type !== "boundary.returned"
      )
        return `events[${index}].type`;
      const payload = { schemaVersion: 1 as const, ...exchange.payload };
      const source = executing.policy.boundaryExchanges?.find(
        (entry) => entry.id === payload.boundaryId,
      );
      if (source === undefined || source.name !== payload.boundaryName)
        return `events[${index + 1}].payload.boundaryId`;
      const { boundaryName: _boundaryName, ...exchanged } = payload;
      const ordinaryPayload =
        paid?.type === "resource.boundary-paid"
          ? { ...exchanged, paymentObjectId: paid.payload.objectId }
          : exchanged;
      const problem = boundaryExchangeRefusal(
        state,
        executing.policy,
        ordinaryPayload,
        exchange.attribution.effectiveActorId,
      );
      if (problem !== undefined) return `events[${index + 1}].${problem}`;
      if (
        paid?.type === "resource.boundary-paid" &&
        (canonicalSerialize(paid.payload) !==
          canonicalSerialize(
            boundaryPayment(state, source, ordinaryPayload, paid.payload.objectId),
          ) ||
          paid.simulationTime !== exchange.simulationTime ||
          canonicalSerialize(paid.attribution) !== canonicalSerialize(exchange.attribution))
      )
        return `events[${index + 2}].payload`;
      for (const companion of [event, returned]) {
        if (
          canonicalSerialize(companion.payload) !==
            canonicalSerialize({ actorId: payload.actorId, boundaryId: payload.boundaryId }) ||
          companion.simulationTime !== exchange.simulationTime ||
          canonicalSerialize(companion.attribution) !== canonicalSerialize(exchange.attribution)
        )
          return `events[${index}].payload`;
      }
      if (
        command?.boundaryId !== undefined &&
        canonicalSerialize(commandPayload) !== canonicalSerialize(ordinaryPayload)
      )
        return `events[${index + 1}].payload`;
    } else if (event.type === "resource.boundary-exchanged") {
      if (events[index - 1]?.type !== "boundary.departed") return `events[${index}].type`;
    } else if (event.type === "resource.boundary-paid") {
      if (events[index - 1]?.type !== "resource.boundary-exchanged") return `events[${index}].type`;
    } else if (event.type === "boundary.returned") {
      const previous = events[index - 1]?.type;
      if (previous !== "resource.boundary-exchanged" && previous !== "resource.boundary-paid")
        return `events[${index}].type`;
    }
    try {
      state = reduceOnce(state, event);
    } catch {
      return `events[${index}].payload`;
    }
  }
  return canonicalSerialize(state.boundaryExchanges ?? null) ===
    canonicalSerialize(final.boundaryExchanges ?? null)
    ? undefined
    : "state.boundaryExchanges";
}

export const boundaryExchangeActs: WorldActs = {
  acts: {
    "boundary.exchange": {
      scope: thingsScope("actorId", "objectId", "paymentObjectId"),
      emits: [
        "boundary.departed",
        "resource.boundary-exchanged",
        "resource.boundary-paid",
        "boundary.returned",
      ],
      run: ({ state, input, payload, emit }) => {
        const p = payload as BoundaryExchangePayload;
        const source = input.pack.pack.policy.boundaryExchanges!.find(
          (entry) => entry.id === p.boundaryId,
        )!;
        const crossing = { boundaryId: p.boundaryId, actorId: p.actorId };
        const { paymentObjectId, ...exchanged } = withoutVersion(
          payload,
        ) as BoundaryExchangePayload;
        emit({ type: "boundary.departed", payload: crossing });
        emit({
          type: "resource.boundary-exchanged",
          payload: { ...exchanged, boundaryName: source.name },
        });
        if (paymentObjectId !== undefined)
          emit({
            type: "resource.boundary-paid",
            payload: boundaryPayment(state, source, p, paymentObjectId),
          });
        emit({ type: "boundary.returned", payload: crossing });
      },
    },
  },
  checks: [
    {
      order: 10,
      register: ({ preconditions }) =>
        preconditions.register({
          name: "boundary.state-matches-policy",
          version: 1,
          readsPolicy: true,
          check: ({ state, input }) => boundaryExchangeDisagreement(input.pack.pack.policy, state),
        }),
    },
    {
      order: 110,
      register: ({ registerPre }) =>
        registerPre("boundary.exchange", ({ state, payload, input, command }) =>
          command.type === "boundary.exchange"
            ? boundaryExchangeRefusal(
                state,
                input.pack.pack.policy,
                payload as BoundaryExchangePayload,
                input.attribution.effectiveActorId,
              )
            : undefined,
        ),
    },
    {
      order: 120,
      register: ({ invariants }) =>
        invariants.register({
          name: "boundary.journaled-exchange",
          version: 1,
          readsPolicy: true,
          check: ({ initial, state, events, payload }) =>
            boundaryJournalDisagreement(initial, state, events, payload),
        }),
    },
  ],
};
