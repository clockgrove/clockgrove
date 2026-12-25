import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  ORDER_LIFE_MS,
  type OrderEnd,
  type OrderEventData,
  type OrderResult,
  type OrderStop,
  orderCarriedBy,
  orderHome,
  orderMoved,
  orderPlace,
  orderRoom,
  taskBodies,
  underWay,
  type WorldEntity,
  type WorldOrder,
  type WorldState,
  withContents,
  withinLife,
} from "@clockgrove/domain";
import { movable } from "./belief-acts.js";
import { needRoom } from "./executing.js";
import type { OrderFacts } from "./input.js";
import { active, children } from "./things.js";

/** Decision: a carrier who cannot go on tries again after five world minutes, then ever less often. */
const FIRST_RETRY_MS = 300_000n;
/** Decision: an hour is the longest a freed carrier takes to notice. */
const LAST_RETRY_MS = 3_600_000n;
/** Decision: held a whole world day, they give it up. */
export const HELD_LIMIT_MS = 86_400_000n;

const entityOf = ({ entities }: WorldState, id: string) =>
  entities.find(({ objectId }) => objectId === id);

const isSomeone = (entity: WorldEntity) =>
  entity.needs !== undefined || entity.conversationMode !== undefined;

/** The order whose carrier goes on next, when one does by `through`; the first in id order of a tie. */
export function nextOrder(
  { orders }: Pick<WorldState, "orders">,
  through: bigint,
): (WorldOrder & { readonly nextAt: SimTimeMs }) | undefined {
  let next: (WorldOrder & { readonly nextAt: SimTimeMs }) | undefined;
  for (const order of orders ?? [])
    if (
      order.nextAt !== null &&
      order.nextAt <= through &&
      (next === undefined || order.nextAt < next.nextAt)
    )
      next = order as WorldOrder & { readonly nextAt: SimTimeMs };
  return next;
}

/**
 * What the carrier of a due order does at its time: goes on, tries the task, brings word, or finds
 * they cannot. Only here does an order meet the world as it is, so nothing it finds out is known to
 * who gave it before the carrier brings it back ([orders](../../docs/orders.md)).
 */
export function orderStep(
  state: WorldState,
  order: WorldOrder & { readonly nextAt: SimTimeMs },
  facts: OrderFacts | undefined,
  /** Whom the command being run moves itself, who goes nowhere else meanwhile. */
  mover: string | undefined,
): OrderEventData {
  const at = order.nextAt;
  const { orderId, carrierId } = order;
  const carrier = entityOf(state, carrierId);
  const room = orderRoom(order);
  const here = { orderId, objectId: carrierId, spaceId: carrier?.spaceId ?? room };
  const stopped = (cause: OrderEnd): OrderEventData => ({
    type: "order.stopped",
    payload: { ...here, stage: order.stage as "out" | "back", cause },
  });
  const held = (cause: Exclude<OrderEnd, "died" | "too-long">): OrderEventData => {
    const since = order.heldSince ?? at;
    const passed = at - since;
    if (passed >= HELD_LIMIT_MS) return stopped(cause);
    const wait =
      passed < FIRST_RETRY_MS ? FIRST_RETRY_MS : passed > LAST_RETRY_MS ? LAST_RETRY_MS : passed;
    const next = at + wait < since + HELD_LIMIT_MS ? at + wait : since + HELD_LIMIT_MS;
    return { type: "order.held", payload: { ...here, cause, nextAt: withinLife(order, next) } };
  };
  if (carrier === undefined || !active(carrier)) return stopped("died");
  if (at - order.givenAt >= ORDER_LIFE_MS) return stopped("too-long");
  if (carrier.spaceId !== room) return held("away");
  const present = (personaId: string | undefined, spaceId: string) =>
    facts?.present.some((one) => one.personaId === personaId && one.spaceId === spaceId) === true;
  if (order.keptBy !== undefined && present(order.keptBy, room)) return held("kept");
  if (carrier.useCondition?.lead !== undefined) return held("led");
  if (carrier.containment?.containerId !== undefined) return held("shut-in");
  if (mover === carrierId) return held("busy");

  const way = order.stage === "out" ? order.out : order.back;
  const stop = way[order.reached];
  if (stop !== undefined) {
    const gone = orderMoved(state, order, stop);
    if (gone === undefined) return held("busy");
    const { moved } = gone;
    const nextAt = after(order, at, way[order.reached + 1]);
    return {
      type: "order.moved",
      payload: { ...here, spaceId: stop.spaceId, moved, nextAt },
    };
  }
  if (order.stage === "back") return { type: "order.arrived", payload: here };

  needRoom(room);
  const result = tried(state, order, carrier, facts);
  const targetId = order.task.objectId;
  const runner =
    order.word === "return"
      ? undefined
      : order.runners.find((id) => id !== carrierId && canRun(state, id, orderPlace(order), facts));
  return {
    type: "order.tried",
    payload: {
      ...here,
      ...(targetId !== undefined && { targetId }),
      result,
      ...(order.task.kind === "take" && result === "done" && { fetched: targetId! }),
      carrierId: runner ?? carrierId,
      nextAt: after(order, at, order.back[0]),
    },
  };
}

const after = (order: WorldOrder, at: bigint, stop: OrderStop | undefined) =>
  withinLife(order, at + (stop?.takesMs ?? 0n));

/** What a carrier says to whom a `tell` is for, as the step that did it. */
export function orderWords(
  { task }: WorldOrder,
  { type, payload }: OrderEventData,
): Extract<OrderEventData, { type: "order.told" }> | undefined {
  if (type !== "order.tried" || payload.result !== "done" || task.kind !== "tell") return undefined;
  const { orderId, objectId, spaceId } = payload;
  const { objectId: recipientId, text } = task;
  return {
    type: "order.told",
    payload: { orderId, objectId, spaceId, recipientId: recipientId!, text },
  };
}

/** Whether nobody can see in the place, by the flames there are when someone looks. */
function isDark({ entities }: WorldState, place: string, facts: OrderFacts | undefined): boolean {
  const litFrom = facts?.dark.find(({ spaceId }) => spaceId === place)?.litFrom;
  return (
    litFrom !== undefined &&
    !entities.some(
      (entity) =>
        facts!.burning.includes(entity.objectId) &&
        active(entity) &&
        entity.containment?.containerId === undefined &&
        litFrom.includes(entity.spaceId),
    )
  );
}

/** Whether the giver of an order is where its word now waits, and so hears it. */
export const hearsWord = (order: WorldOrder, facts: OrderFacts | undefined): boolean =>
  order.stage === "home" &&
  facts?.present.some(
    ({ personaId, spaceId }) => personaId === order.personaId && spaceId === orderHome(order),
  ) === true;

/** What comes of the task where the character stands, by the world as it is there. */
function tried(
  state: WorldState,
  { task, out }: WorldOrder,
  character: WorldEntity,
  facts: OrderFacts | undefined,
): OrderResult {
  const place = out.at(-1)!.spaceId;
  const target = task.objectId === undefined ? undefined : entityOf(state, task.objectId);
  if (task.kind !== "tell" && isDark(state, place, facts)) return "too-dark";
  // In someone's hands or inside something, it is not lying there to be found.
  if (
    target === undefined ||
    !active(target) ||
    target.spaceId !== place ||
    target.containment?.containerId !== undefined ||
    facts?.carried.includes(target.objectId) ||
    (task.kind === "tell" && !isSomeone(target))
  )
    return "missing";
  if (task.kind !== "take") return "done";
  if (task.barred || isSomeone(target) || !movable(state, target)) return "refused";
  // Nobody judged whether they may carry what was put in it since.
  for (const id of withContents(state.entities, [target.objectId]))
    if (id !== target.objectId && !task.holding?.includes(id as ObjectId)) return "refused";
  const holds = children(state, character.objectId).length;
  return holds < (character.containment?.capacity ?? 0) ? "done" : "hands-full";
}

/** Whether someone at the place is free to run with word, empty-handed. */
function canRun(
  state: WorldState,
  id: ObjectId,
  spaceId: string,
  facts: OrderFacts | undefined,
): boolean {
  const body = entityOf(state, id);
  return (
    body !== undefined &&
    active(body) &&
    isSomeone(body) &&
    body.spaceId === spaceId &&
    body.containment?.containerId === undefined &&
    body.useCondition?.lead === undefined &&
    children(state, id).length === 0 &&
    facts?.holding.includes(id) !== true &&
    orderCarriedBy(state, id) === undefined &&
    state.promises?.some(
      (promise) =>
        promise.task !== undefined &&
        (promise.promisorId === id || taskBodies(promise, state.entities).includes(id)),
    ) !== true
  );
}

/** Everyone and everything an order due by `through` may ask about, for the place its step reads. */
export const orderReads = (order: WorldOrder, facts: OrderFacts | undefined): readonly string[] => {
  if (!underWay(order)) return [];
  const { carrierId, task, carried, inside, runners } = order;
  const named = task.objectId === undefined ? [] : [task.objectId];
  // What burns may be brought to a dark place by then, from wherever it is now.
  return [carrierId, ...named, ...carried, ...inside, ...runners, ...(facts?.burning ?? [])];
};
