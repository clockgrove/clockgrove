// package-export: *

import type { ObjectId, SimTimeMs, SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { applyBeliefAct, releaseHeld } from "./belief-acts.js";
import { findEntity } from "./entity-list.js";
import { relocated, withContents } from "./relocation.js";
import type { WorldEntity, WorldState } from "./world.js";

/** At most this many orders in a world. Decision: as many as its open trades (`MAX_OPEN_TRADES`). */
export const MAX_ORDERS = 64;
/** At most this many of them are one player's. Decision: as many as a visitor's open offers. */
export const MAX_PLAYER_ORDERS = 8;
/** The most rooms a carrier goes through one way. Decision: far past any pack's longest way across. */
export const MAX_ORDER_STOPS = 64;
/** The most characters an order lists who might run with its word. Decision: a small village. */
export const MAX_ORDER_RUNNERS = 16;
/** Decision: 30 world days, after which nobody still carries an order or its word. */
export const ORDER_LIFE_MS = 2_592_000_000n;

/** A room on a carrier's way, and how long the way into it takes. */
export interface OrderStop {
  readonly spaceId: SpaceId;
  readonly frameId: SpatialFrameId;
  readonly takesMs: bigint;
}

/**
 * What an order is about: a thing or person its giver could mean, or, as `named`, words of theirs that
 * mean nothing they know. Those are never matched with anything, though they may be a hidden thing's id.
 */
export type OrderTarget =
  | { readonly objectId: ObjectId; readonly named?: undefined }
  | { readonly named: string; readonly objectId?: undefined };

/** What a character is sent to do. */
export type OrderTask = OrderTarget &
  (
    | { readonly kind: "find" }
    /** `barred`: the pack's rules never let them take this up and carry it back. */
    | {
        readonly kind: "take";
        readonly barred?: true;
        /** All that was inside the thing when that was judged: with more in it, they leave it. */
        readonly holding?: readonly ObjectId[];
      }
    | { readonly kind: "tell"; readonly text: string }
  );

/** How word is to come back: with the character, by a runner's mouth, or written. */
export const ORDER_WORDS = Object.freeze(["return", "runner", "letter"] as const);
export type OrderWord = (typeof ORDER_WORDS)[number];

/** What came of the task: `done`, or why not. */
export const ORDER_RESULTS = Object.freeze([
  "done",
  "missing",
  "too-dark",
  "refused",
  "hands-full",
] as const);
export type OrderResult = (typeof ORDER_RESULTS)[number];

/** Why a carrier does not go on; `questioned` only costs time. */
export const ORDER_HOLDS = Object.freeze([
  "questioned",
  "kept",
  "led",
  "shut-in",
  "away",
  "busy",
] as const);
export type OrderHold = (typeof ORDER_HOLDS)[number];
/** Why an order or its word got no further. */
export type OrderEnd = Exclude<OrderHold, "questioned"> | "died" | "too-long";

/**
 * An order a player gave a character ([orders](../docs/orders.md)). `out` is on the way with the
 * order, `back` on the way with word, `home` where the player gave it, waiting to be heard, `told`
 * heard, and `lost` stopped for good on the way.
 */
export interface WorldOrder {
  readonly orderId: string;
  /** The persona of the player who gave it. */
  readonly personaId: string;
  readonly characterId: ObjectId;
  /** Who carries the order now, or its word: the character, or the runner it sent. */
  readonly carrierId: ObjectId;
  readonly task: OrderTask;
  readonly word: OrderWord;
  readonly givenAt: SimTimeMs;
  /** The way there; its last stop is the place. */
  readonly out: readonly OrderStop[];
  /** The way back; its last stop is the room the order was given in. */
  readonly back: readonly OrderStop[];
  /** Who may run with word, in the order they are looked for. */
  readonly runners: readonly ObjectId[];
  readonly stage: "out" | "back" | "home" | "told" | "lost";
  /** The stops of this way already reached. */
  readonly reached: number;
  /** When the carrier reaches the next stop or, there, tries the task; null once nothing is due. */
  readonly nextAt: SimTimeMs | null;
  /** The persona of the visitor who keeps the carrier with them. */
  readonly keptBy?: string;
  /** Since when the carrier has not been able to go on. */
  readonly heldSince?: SimTimeMs;
  /** The things the carrier holds, which go along. */
  readonly carried: readonly ObjectId[];
  /** All that was inside the carrier or those things when it set out: no more may go. */
  readonly inside: readonly ObjectId[];
  /** The thing taken at the place, while it is on its way back. */
  readonly fetched?: ObjectId;
  readonly outcome?: { readonly result: OrderResult; readonly at: SimTimeMs };
  /** When it was told, or lost, and why it was lost. */
  readonly ended?: { readonly at: SimTimeMs; readonly cause?: OrderEnd };
}

/** What every order's event says: which order, who carries it or its word, and where they are. */
interface OrderEventAt {
  readonly orderId: string;
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
}
export type OrderEventData =
  | Readonly<{ type: "order.given"; payload: OrderEventAt & Readonly<{ order: WorldOrder }> }>
  /** The carrier is in the next room (`spaceId`), with everything `moved` names. */
  | Readonly<{
      type: "order.moved";
      payload: OrderEventAt &
        Readonly<{
          tracks?: readonly import("./footprints.js").Track[];
          moved: readonly ObjectId[];
          nextAt: SimTimeMs;
        }>;
    }>
  /** The carrier says the words of a `tell` to whom they are for, who alone hears them. */
  | Readonly<{
      type: "order.told";
      payload: OrderEventAt & Readonly<{ recipientId: ObjectId; text: string }>;
    }>
  /** The character tried the task; `carrierId` sets out with word of it. */
  | Readonly<{
      type: "order.tried";
      payload: OrderEventAt &
        Readonly<{
          /** Absent when the order's words named nothing its giver knew. */
          targetId?: ObjectId;
          result: OrderResult;
          fetched?: ObjectId;
          carrierId: ObjectId;
          nextAt: SimTimeMs;
        }>;
    }>
  | Readonly<{
      type: "order.held";
      payload: OrderEventAt & Readonly<{ cause: OrderHold; personaId?: string; nextAt: SimTimeMs }>;
    }>
  /** It got no further than `spaceId`; one stopped on the way out was never carried out. */
  | Readonly<{
      type: "order.stopped";
      payload: OrderEventAt & Readonly<{ stage: "out" | "back"; cause: OrderEnd }>;
    }>
  /** Word is in the room the order was given in. */
  | Readonly<{ type: "order.arrived"; payload: OrderEventAt }>
  /** The player heard it. */
  | Readonly<{ type: "order.reported"; payload: OrderEventAt }>;

const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const LAST_TIME = (1n << 63n) - 1n;
const time = z.bigint().min(0n).max(LAST_TIME);
const names = z.array(name).refine((ids) => new Set(ids).size === ids.length);
const way = z
  .array(
    z.strictObject({
      spaceId: name,
      frameId: name,
      takesMs: z.bigint().min(1n).max(ORDER_LIFE_MS),
    }),
  )
  .min(1)
  .max(MAX_ORDER_STOPS);
const target = { objectId: name.optional(), named: name.optional() };
const task = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("find"), ...target }),
    z.strictObject({
      kind: z.literal("take"),
      ...target,
      barred: z.literal(true).optional(),
      holding: names.optional(),
    }),
    z.strictObject({
      kind: z.literal("tell"),
      ...target,
      text: z
        .string()
        .min(1)
        .max(512)
        .refine((value) => value.isWellFormed() && !value.includes("\u0000")),
    }),
  ])
  .refine(({ objectId, named }) => (objectId === undefined) !== (named === undefined));
const orderSchema = z
  .strictObject({
    orderId: name,
    personaId: name,
    characterId: name,
    carrierId: name,
    task,
    word: z.enum(ORDER_WORDS),
    givenAt: time,
    out: way,
    back: way,
    runners: names.max(MAX_ORDER_RUNNERS),
    stage: z.enum(["out", "back", "home", "told", "lost"]),
    reached: z.number().int().min(0).max(MAX_ORDER_STOPS),
    nextAt: time.nullable(),
    keptBy: name.optional(),
    heldSince: time.optional(),
    carried: names,
    inside: names,
    fetched: name.optional(),
    outcome: z.strictObject({ result: z.enum(ORDER_RESULTS), at: time }).optional(),
    ended: z
      .strictObject({
        at: time,
        cause: z.enum(["kept", "led", "shut-in", "away", "busy", "died", "too-long"]).optional(),
      })
      .optional(),
  })
  .refine(
    ({ stage, reached, nextAt, out, back, outcome, ended, ...order }) =>
      // One lost before the task was tried stopped on the way out.
      reached <= (outcome === undefined ? out : back).length &&
      (nextAt === null || nextAt <= order.givenAt + ORDER_LIFE_MS) &&
      (nextAt !== null) === (stage === "out" || stage === "back") &&
      (stage === "lost" || (outcome !== undefined) === (stage !== "out")) &&
      (ended !== undefined) === (stage === "told" || stage === "lost") &&
      (order.task.kind !== "take" || order.word === "return"),
  );
const stateSchema = z
  .array(orderSchema)
  .max(MAX_ORDERS)
  .refine((orders) =>
    orders.every((order, i) => i === 0 || orders[i - 1]!.orderId < order.orderId),
  );

export function validateOrders(value: unknown): asserts value is readonly WorldOrder[] {
  const parsed = stateSchema.safeParse(value);
  if (parsed.success) return;
  const at = parsed.error.issues[0]?.path.map(String).join(".");
  throw new DomainValidationError(at ? `state.orders.${at}` : "state.orders", "invalid orders");
}

/** No step of an order is overdue, and none was given after `now`. */
export function validateOrdersAt(orders: readonly WorldOrder[], now: SimTimeMs): void {
  for (const [index, { givenAt, nextAt }] of orders.entries())
    if (givenAt > now || (nextAt !== null && nextAt < now))
      throw new DomainValidationError(
        `state.orders[${index}].nextAt`,
        "an order's step is overdue",
      );
}

/** The place an order sends its character to. */
export const orderPlace = ({ out }: WorldOrder): SpaceId => out.at(-1)!.spaceId;
/** The room an order was given in, where its word comes back to. */
export const orderHome = ({ back }: WorldOrder): SpaceId => back.at(-1)!.spaceId;

/** Whether someone is on the way with an order or its word. */
export const underWay = ({ stage }: WorldOrder): boolean => stage === "out" || stage === "back";

/** `at`, or when the order's life ends if that is sooner: its carrier stops then, wherever they are. */
export const withinLife = ({ givenAt }: Pick<WorldOrder, "givenAt">, at: bigint): SimTimeMs =>
  (at < givenAt + ORDER_LIFE_MS ? at : givenAt + ORDER_LIFE_MS) as SimTimeMs;

/** The room an order's carrier is in while under way, as far as the order knows. */
export function orderRoom(order: WorldOrder): SpaceId {
  const [way, before] =
    order.stage === "out" ? [order.out, orderHome(order)] : [order.back, orderPlace(order)];
  return order.reached === 0 ? before : way[order.reached - 1]!.spaceId;
}

/** The order `id` is on the way with, or with word of. */
export const orderCarriedBy = (state: Pick<WorldState, "orders">, id: string) =>
  state.orders?.find((order) => order.carrierId === id && underWay(order));

/** Everyone and everything an order's next step may move or touch. */
export const orderThings = (order: WorldOrder): readonly string[] => [
  order.carrierId,
  ...order.carried,
  ...order.inside,
  ...(order.fetched === undefined ? [] : [order.fetched]),
];

/**
 * The entities once the carrier is in `stop`, and who and what went, in id order. Undefined when they
 * cannot go, or something put in them since, which nobody judged fit to leave, would go too.
 */
export function orderMoved(
  state: Pick<WorldState, "entities" | "spatialFrames">,
  order: WorldOrder,
  stop: OrderStop,
): { readonly entities: readonly WorldEntity[]; readonly moved: readonly ObjectId[] } | undefined {
  const bodies = [order.carrierId, ...order.carried];
  const judged = new Set<string>(orderThings(order));
  const going = withContents(state.entities, bodies);
  for (const id of going) if (!judged.has(id)) return undefined;
  const entities = relocated(state, bodies, stop);
  return entities && { entities, moved: [...going].sort() as ObjectId[] };
}

/**
 * `orders` with room for one more of `personaId`'s, or undefined when there is none. The player's
 * oldest order that is over for them goes first: one they heard of, else one past its life. One still
 * under way stays until it stops, which its life's end makes it do.
 */
export function roomForOrder(
  orders: readonly WorldOrder[],
  personaId: string,
  now: bigint,
): readonly WorldOrder[] | undefined {
  const over = (order: WorldOrder) =>
    order.stage === "told" ? 0 : !underWay(order) && order.givenAt + ORDER_LIFE_MS <= now ? 1 : 2;
  const oldest = (those: readonly WorldOrder[]) =>
    those
      .filter((order) => over(order) < 2)
      .sort((a, b) => over(a) - over(b) || (a.givenAt < b.givenAt ? -1 : 1))[0];
  let kept = orders;
  for (const [limit, own] of [
    [MAX_PLAYER_ORDERS, (order: WorldOrder) => order.personaId === personaId],
    [MAX_ORDERS, () => true],
  ] as const) {
    if (kept.filter(own).length < limit) continue;
    const gone = oldest(kept.filter(own));
    if (gone === undefined) return undefined;
    kept = kept.filter((order) => order !== gone);
  }
  return kept;
}

const refuse = (path: string): never => {
  throw new DomainValidationError(`event.payload.${path}`, "the order does not stand so");
};

/** `order` with nobody and nothing holding its carrier up. */
function free({ keptBy: _keptBy, heldSince: _since, ...order }: WorldOrder): WorldOrder {
  return order;
}

/** `order` once nobody goes on with it: a thing fetched was put down, and is no longer part of it. */
function settled({ fetched: _fetched, ...order }: WorldOrder): WorldOrder {
  return { ...free(order), nextAt: null };
}

/** The orders and entities after an order's event. */
export function reduceOrderEvent(
  state: WorldState,
  event: OrderEventData & { readonly simulationTime: SimTimeMs },
): Pick<WorldState, "orders" | "entities"> {
  const { orderId, objectId, spaceId } = event.payload;
  const now = event.simulationTime;
  const orders = state.orders ?? [];
  if (event.type === "order.given") {
    const { order } = event.payload;
    validateOrders([order]);
    if (
      order.orderId !== orderId ||
      order.stage !== "out" ||
      order.reached !== 0 ||
      order.givenAt !== now ||
      order.carrierId !== objectId ||
      order.characterId !== objectId ||
      findEntity(state.entities, objectId)?.spaceId !== spaceId ||
      orderHome(order) !== spaceId ||
      orderCarriedBy(state, objectId) !== undefined ||
      orders.some((other) => other.orderId === orderId)
    )
      refuse("order");
    const kept = roomForOrder(orders, order.personaId, now) ?? refuse("order");
    return {
      entities: state.entities,
      orders: [...kept, order].sort((a, b) => (a.orderId < b.orderId ? -1 : 1)),
    };
  }
  const order = orders.find((one) => one.orderId === orderId) ?? refuse("orderId");
  if (order.carrierId !== objectId) refuse("objectId");
  let entities = state.entities;
  const putDown = () => {
    const holder = findEntity(entities, objectId);
    if (order.fetched !== undefined && holder !== undefined)
      entities = releaseHeld(entities, holder, order.fetched);
  };
  const next = ((): WorldOrder => {
    if (event.type === "order.reported") {
      // Heard where it was awaited, or from its carrier, met on the way back.
      if (order.stage !== "home" && order.stage !== "back") refuse("orderId");
      putDown();
      return { ...settled(order), stage: "told", ended: { at: now } };
    }
    if (!underWay(order)) refuse("orderId");
    switch (event.type) {
      case "order.moved": {
        const stop = (order.stage === "out" ? order.out : order.back)[order.reached];
        if (stop === undefined || stop.spaceId !== spaceId || order.nextAt !== now)
          return refuse("spaceId");
        const gone = orderMoved(state, order, stop) ?? refuse("moved");
        if (gone.moved.join("\0") !== event.payload.moved.join("\0")) refuse("moved");
        entities = gone.entities;
        return { ...free(order), reached: order.reached + 1, nextAt: event.payload.nextAt };
      }
      case "order.told": {
        const { recipientId, text } = event.payload;
        if (
          order.stage !== "out" ||
          order.reached !== order.out.length ||
          order.task.kind !== "tell" ||
          order.task.objectId !== recipientId ||
          order.task.text !== text
        )
          refuse("recipientId");
        return order;
      }
      case "order.tried": {
        const { result, fetched, carrierId, nextAt } = event.payload;
        if (
          order.stage !== "out" ||
          order.reached !== order.out.length ||
          (fetched !== undefined) !== (order.task.kind === "take" && result === "done")
        )
          refuse("result");
        const inside: ObjectId[] = [];
        if (fetched !== undefined) {
          if (fetched !== order.task.objectId) refuse("fetched");
          inside.push(...([...withContents(entities, [fetched])] as ObjectId[]));
          const act = { act: "take-thing", outcome: "taken", beliefRef: "", planId: "" } as const;
          entities = applyBeliefAct(entities, {
            ...act,
            actorId: objectId,
            objectId: fetched,
            placeId: objectId,
          });
        }
        const runs = carrierId !== objectId;
        if (runs && (!order.runners.includes(carrierId) || order.word === "return"))
          refuse("carrierId");
        return {
          ...free(order),
          carrierId,
          stage: "back",
          reached: 0,
          nextAt,
          carried: runs ? [] : order.carried,
          inside: runs ? [] : [...new Set([...order.inside, ...inside])].sort(),
          ...(fetched !== undefined && { fetched }),
          outcome: { result, at: now },
        };
      }
      case "order.held": {
        const { cause, personaId, nextAt } = event.payload;
        if (nextAt < now) refuse("nextAt");
        if (cause === "questioned") return { ...order, nextAt };
        if (cause === "kept" && personaId !== undefined)
          return { ...order, keptBy: personaId, nextAt };
        const { keptBy, ...rest } = order;
        return {
          ...rest,
          ...(cause === "kept" && keptBy !== undefined && { keptBy }),
          heldSince: order.heldSince ?? now,
          nextAt,
        };
      }
      case "order.stopped":
        if (event.payload.stage !== order.stage) refuse("stage");
        putDown();
        return {
          ...settled(order),
          stage: "lost",
          ended: { at: now, cause: event.payload.cause },
        };
      case "order.arrived":
        if (order.stage !== "back" || order.reached !== order.back.length) refuse("orderId");
        putDown();
        return { ...settled(order), stage: "home" };
    }
  })();
  return { entities, orders: orders.map((one) => (one === order ? next : one)) };
}
