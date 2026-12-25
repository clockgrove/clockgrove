import type { ObjectId } from "@clockgrove/contracts";
import { RESOURCE_KINDS, type WorldState } from "@clockgrove/domain";
import type { WorldSemanticEvent } from "./input.js";
import { entityPath } from "./things.js";

/** `resource.quantity-conservation`, the kernel invariant that no resource quantity appears or vanishes without a cause. */
export const RESOURCE_CONSERVATION_INVARIANT = "resource.quantity-conservation";
export const RESOURCE_CONSERVATION_VERSION = 1;

/** Exact material totals; safe-integer per-holder quantities never lose aggregate precision. */
export function worldResourceTotals(state: WorldState): Readonly<Record<string, bigint>> {
  return Object.freeze(
    Object.fromEntries(
      RESOURCE_KINDS.map((kind) => [
        kind,
        state.entities.reduce(
          (total, entity) =>
            total + (entity.resource?.kind === kind ? BigInt(entity.resource.quantity) : 0n),
          0n,
        ),
      ]),
    ),
  );
}

/**
 * The signed resource quantity journaled events added: per resource kind to the world's total, and
 * per holder and kind. Its size grows with the holders it names, not with the events.
 */
export interface ResourceQuantityChanges {
  readonly totals: Record<string, bigint>;
  readonly holders: Map<ObjectId, Map<string, bigint>>;
}

export function emptyResourceQuantityChanges(): ResourceQuantityChanges {
  return {
    totals: Object.fromEntries(RESOURCE_KINDS.map((kind) => [kind, 0n])),
    holders: new Map(),
  };
}

/**
 * Adds what each event changed to `changes`: the one reading of resource causes the
 * `resource.quantity-conservation@1` invariant applies, per call or over a whole run.
 */
export function addResourceQuantityChanges(
  changes: ResourceQuantityChanges,
  events: readonly WorldSemanticEvent[],
): void {
  const change = (objectId: ObjectId, kind: string, quantity: bigint) => {
    const holder = changes.holders.get(objectId) ?? new Map<string, bigint>();
    holder.set(kind, (holder.get(kind) ?? 0n) + quantity);
    changes.holders.set(objectId, holder);
  };
  for (const event of events) {
    switch (event.type) {
      case "object.created":
        if (event.payload.object.resource !== undefined) {
          changes.totals[event.payload.object.resource.kind]! += BigInt(
            event.payload.quantityAdded,
          );
          change(
            event.payload.object.objectId,
            event.payload.object.resource.kind,
            BigInt(event.payload.quantityAdded),
          );
        }
        break;
      case "object.retired":
        if (event.payload.kind !== null) {
          changes.totals[event.payload.kind]! -= BigInt(event.payload.quantityRemoved);
          change(
            event.payload.objectId,
            event.payload.kind,
            -BigInt(event.payload.quantityRemoved),
          );
        }
        break;
      case "resource.offered":
        changes.totals[event.payload.kind]! += BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.consumed":
        changes.totals[event.payload.kind]! -= BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, -BigInt(event.payload.quantity));
        break;
      case "resource.appeared":
        changes.totals[event.payload.kind]! += BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.weather-integrated": {
        const delta = BigInt(event.payload.collected) - BigInt(event.payload.evaporated);
        changes.totals.water! += delta;
        change(event.payload.objectId, "water", delta);
        break;
      }
      case "growth.stage-changed": {
        const quantity =
          BigInt(event.payload.yield?.quantity ?? 0) - BigInt(event.payload.spoiled?.quantity ?? 0);
        if (event.payload.yield !== undefined || event.payload.spoiled !== undefined) {
          changes.totals.food! += quantity;
          change(event.payload.objectId, "food", quantity);
        }
        break;
      }
      case "plot.watered":
        changes.totals.water! -= BigInt(event.payload.quantity);
        change(event.payload.fromObjectId, "water", -BigInt(event.payload.quantity));
        break;
      case "plot.released":
      case "claim.lapsed": {
        const lost = "lost" in event.payload ? (event.payload.lost?.quantity ?? 0) : 0;
        if (lost > 0 && "objectId" in event.payload) {
          changes.totals.food! -= BigInt(lost);
          change(event.payload.objectId as ObjectId, "food", -BigInt(lost));
        }
        break;
      }
      case "resource.purchase-granted":
      case "resource.purchase-refunded": {
        const delta =
          BigInt(event.payload.quantity) * (event.type === "resource.purchase-granted" ? 1n : -1n);
        changes.totals[event.payload.kind]! += delta;
        change(event.payload.objectId, event.payload.kind, delta);
        break;
      }
      case "resource.boundary-exchanged": {
        const delta =
          BigInt(event.payload.quantity) * (event.payload.direction === "import" ? 1n : -1n);
        changes.totals[event.payload.kind]! += delta;
        change(event.payload.objectId, event.payload.kind, delta);
        break;
      }
      case "resource.boundary-paid":
        changes.totals[event.payload.kind]! += BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.transferred":
        change(event.payload.fromObjectId, event.payload.kind, -BigInt(event.payload.quantity));
        change(event.payload.toObjectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.spoiled":
        changes.totals[event.payload.kind]! -= BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, -BigInt(event.payload.quantity));
        break;
    }
  }
}

/**
 * The `resource.quantity-conservation@1` verdict: every quantity is a valid non-negative safe
 * integer, and from `initial` to `state` each kind's world total and each holder's quantity changed
 * by exactly `changes`. The offending path, or undefined when it holds.
 */
export function checkResourceQuantityConservation(
  initial: WorldState,
  state: WorldState,
  changes: ResourceQuantityChanges,
): string | undefined {
  for (const entity of state.entities) {
    if (
      entity.resource !== undefined &&
      (!RESOURCE_KINDS.includes(entity.resource.kind) ||
        !Number.isSafeInteger(entity.resource.quantity) ||
        entity.resource.quantity < 0 ||
        Object.is(entity.resource.quantity, -0))
    )
      return `${entityPath(state, entity)}.resource.quantity`;
  }
  const before = worldResourceTotals(initial),
    after = worldResourceTotals(state);
  for (const kind of RESOURCE_KINDS)
    if (after[kind]! - before[kind]! !== changes.totals[kind]) return `state.resources.${kind}`;
  const beforeHolders = new Map(initial.entities.map((entity) => [entity.objectId, entity]));
  const afterHolders = new Map(state.entities.map((entity) => [entity.objectId, entity]));
  const holderIds = new Set([
    ...beforeHolders.keys(),
    ...afterHolders.keys(),
    ...changes.holders.keys(),
  ]);
  for (const objectId of [...holderIds].sort()) {
    const beforeHolder = beforeHolders.get(objectId);
    const afterHolder = afterHolders.get(objectId);
    for (const kind of RESOURCE_KINDS) {
      const beforeQuantity =
        beforeHolder?.resource?.kind === kind ? BigInt(beforeHolder.resource.quantity) : 0n;
      const afterQuantity =
        afterHolder?.resource?.kind === kind ? BigInt(afterHolder.resource.quantity) : 0n;
      if (afterQuantity - beforeQuantity !== (changes.holders.get(objectId)?.get(kind) ?? 0n))
        return afterHolder === undefined
          ? "state.entities"
          : `${entityPath(state, afterHolder)}.resource.quantity`;
    }
  }
  return undefined;
}
