import type { ObjectId } from "@clockgrove/contracts";
import { RESOURCE_KINDS, type WorldState } from "@clockgrove/domain";
import { pouredBy } from "./events.js";
import type { WorldSemanticEvent } from "./input.js";
import { entityPath } from "./things.js";

/** `resource.quantity-conservation`, the kernel invariant that no resource quantity appears or vanishes without a cause. */
export const RESOURCE_CONSERVATION_INVARIANT = "resource.quantity-conservation";
export const RESOURCE_CONSERVATION_VERSION = 1;

/** A pack may name a kind `constructor`, so only a record's own kinds are read. */
const under = (totals: Readonly<Record<string, bigint>>, kind: string): bigint =>
  Object.hasOwn(totals, kind) ? totals[kind]! : 0n;

/** Exact material totals by kind; safe-integer per-holder quantities never lose aggregate precision. */
export function worldResourceTotals(state: WorldState): Readonly<Record<string, bigint>> {
  const totals: Record<string, bigint> = Object.fromEntries(
    RESOURCE_KINDS.map((kind) => [kind, 0n]),
  );
  for (const { resource } of state.entities)
    if (resource !== undefined)
      totals[resource.kind] = under(totals, resource.kind) + BigInt(resource.quantity);
  return Object.freeze(totals);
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
  events: readonly Pick<WorldSemanticEvent, "type" | "payload">[],
): void {
  const total = (kind: string, quantity: bigint) => {
    changes.totals[kind] = under(changes.totals, kind) + quantity;
  };
  const change = (objectId: ObjectId, kind: string, quantity: bigint) => {
    const holder = changes.holders.get(objectId) ?? new Map<string, bigint>();
    holder.set(kind, (holder.get(kind) ?? 0n) + quantity);
    changes.holders.set(objectId, holder);
  };
  for (const event of events as readonly WorldSemanticEvent[]) {
    switch (event.type) {
      case "object.created":
        if (event.payload.object.resource !== undefined) {
          total(event.payload.object.resource.kind, BigInt(event.payload.quantityAdded));
          change(
            event.payload.object.objectId,
            event.payload.object.resource.kind,
            BigInt(event.payload.quantityAdded),
          );
        }
        break;
      case "place.departed":
      case "place.arrived":
      case "place.returned":
        for (const { objectId, resource } of event.payload.cargo.entities) {
          if (resource === undefined) continue;
          const quantity = BigInt(resource.quantity) * (event.type === "place.departed" ? -1n : 1n);
          total(resource.kind, quantity);
          change(objectId, resource.kind, quantity);
        }
        break;
      case "object.retired":
        if (event.payload.kind !== null) {
          total(event.payload.kind, -BigInt(event.payload.quantityRemoved));
          change(
            event.payload.objectId,
            event.payload.kind,
            -BigInt(event.payload.quantityRemoved),
          );
        }
        break;
      case "resource.offered":
        total(event.payload.kind, BigInt(event.payload.quantity));
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.consumed":
        total(event.payload.kind, -BigInt(event.payload.quantity));
        change(event.payload.objectId, event.payload.kind, -BigInt(event.payload.quantity));
        break;
      case "resource.appeared":
        total(event.payload.kind, BigInt(event.payload.quantity));
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.weather-integrated": {
        const delta = BigInt(event.payload.collected) - BigInt(event.payload.evaporated);
        total("water", delta);
        change(event.payload.objectId, "water", delta);
        break;
      }
      case "growth.stage-changed": {
        const quantity =
          BigInt(event.payload.yield?.quantity ?? 0) - BigInt(event.payload.spoiled?.quantity ?? 0);
        if (event.payload.yield !== undefined || event.payload.spoiled !== undefined) {
          total("food", quantity);
          change(event.payload.objectId, "food", quantity);
        }
        break;
      }
      case "plot.watered":
        total("water", -BigInt(event.payload.quantity));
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
        total(event.payload.kind, delta);
        change(event.payload.objectId, event.payload.kind, delta);
        break;
      }
      case "resource.boundary-exchanged": {
        const delta =
          BigInt(event.payload.quantity) * (event.payload.direction === "import" ? 1n : -1n);
        total(event.payload.kind, delta);
        change(event.payload.objectId, event.payload.kind, delta);
        break;
      }
      case "resource.boundary-paid":
        total(event.payload.kind, BigInt(event.payload.quantity));
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "shop.paid":
      case "resource.transferred":
        for (const moved of pouredBy(event)) {
          change(moved.fromObjectId, moved.kind, -BigInt(moved.quantity));
          change(moved.toObjectId, moved.kind, BigInt(moved.quantity));
        }
        break;
      // What a part takes with it, and what joins, moves between holders and changes no total.
      case "amount.divided":
        change(event.payload.fromObjectId, event.payload.kind, -BigInt(event.payload.quantity));
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "amount.joined":
        change(event.payload.fromObjectId, event.payload.kind, -BigInt(event.payload.quantity));
        change(event.payload.toObjectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "amount.made": {
        const { used, made } = event.payload;
        for (const { objectId, kind, quantity } of used) {
          total(kind, -BigInt(quantity));
          change(objectId, kind, -BigInt(quantity));
        }
        total(made.kind, BigInt(made.quantity));
        change(made.objectId, made.kind, BigInt(made.quantity));
        break;
      }
      case "amount.settled": {
        const delta = BigInt(event.payload.quantity) * (event.payload.change === "make" ? 1n : -1n);
        total(event.payload.kind, delta);
        change(event.payload.objectId, event.payload.kind, delta);
        break;
      }
      // A settlement by hand holds the changes of amounts it made.
      case "delivery.acted":
        if (event.payload.moves) addResourceQuantityChanges(changes, event.payload.moves.changes);
        break;
      case "delivery.given":
      case "trade.settled":
        addResourceQuantityChanges(changes, event.payload.moves.changes);
        break;
      case "lifecycle.died": {
        const { objectId, lost } = event.payload;
        if (lost === undefined) break;
        total(lost.kind, -BigInt(lost.quantity));
        change(objectId, lost.kind, -BigInt(lost.quantity));
        break;
      }
      case "resource.spoiled":
        total(event.payload.kind, -BigInt(event.payload.quantity));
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
      (!Number.isSafeInteger(entity.resource.quantity) ||
        entity.resource.quantity < 0 ||
        Object.is(entity.resource.quantity, -0))
    )
      return `${entityPath(state, entity)}.resource.quantity`;
  }
  const before = worldResourceTotals(initial),
    after = worldResourceTotals(state);
  const kinds = new Set([before, after, changes.totals].flatMap((totals) => Object.keys(totals)));
  for (const kind of kinds)
    if (under(after, kind) - under(before, kind) !== under(changes.totals, kind))
      return `state.resources.${kind}`;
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
    const holderChanges = changes.holders.get(objectId);
    const held = [beforeHolder?.resource?.kind, afterHolder?.resource?.kind];
    // Only the kinds a holder had, has or was said to change: the world's others cost nothing.
    for (const kind of new Set([...held, ...(holderChanges?.keys() ?? [])])) {
      if (kind === undefined) continue;
      const beforeQuantity =
        beforeHolder?.resource?.kind === kind ? BigInt(beforeHolder.resource.quantity) : 0n;
      const afterQuantity =
        afterHolder?.resource?.kind === kind ? BigInt(afterHolder.resource.quantity) : 0n;
      if (afterQuantity - beforeQuantity !== (holderChanges?.get(kind) ?? 0n))
        return afterHolder === undefined
          ? "state.entities"
          : `${entityPath(state, afterHolder)}.resource.quantity`;
    }
  }
  return undefined;
}
