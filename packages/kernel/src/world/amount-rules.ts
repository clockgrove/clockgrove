import type { ObjectId } from "@clockgrove/contracts";
import {
  type AmountEventData,
  type AmountKind,
  type AmountRecipe,
  amountKind,
  type ContainmentPayload,
  isBuiltInKind,
  madeAmountId,
  substanceOf,
  WORLD_MAX_THINGS,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  wornBy,
} from "@clockgrove/domain";
import { burnedReason, isAsh } from "../visitor/ash.js";
import { executing, thingsInWorld } from "./executing.js";
import { active, children, gestatingCount } from "./things.js";

/** Why an act on amounts may not be: where in a command it is wrong, and what a visitor is told. */
export interface AmountRefusal {
  readonly ok: false;
  readonly path: string;
  readonly reason: string;
}
type Ruled<Type extends AmountEventData["type"]> =
  | AmountRefusal
  | {
      readonly ok: true;
      readonly change: {
        [T in Type]: Extract<AmountEventData, { type: T }>;
      }[Type];
    };

const refuse = (path: string, reason: string): AmountRefusal => ({ ok: false, path, reason });

interface Counted {
  readonly entity: WorldEntity;
  readonly kind: AmountKind;
  readonly count: number;
}

function counted(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  objectId: string,
): Counted | undefined {
  const entity = state.entities.find((entry) => entry.objectId === objectId);
  const kind = amountKind(policy, entity?.resource?.kind);
  return entity !== undefined && kind !== undefined && active(entity)
    ? { entity, kind, count: entity.resource!.quantity }
    : undefined;
}

/**
 * How many units may go: all of them, but of a group that acts for itself one always stays to act,
 * and one already consumed is nobody's to use again.
 */
function spare(entity: WorldEntity): number {
  if (entity.useCondition?.consumed) return 0;
  const count = entity.resource?.quantity ?? 0;
  const acts = entity.actor !== undefined && !isBuiltInKind(entity.resource?.kind ?? "food");
  return acts ? Math.max(0, count - 1) : count;
}

/** Things no recipe may use up: one unit of each stays. A vessel is still there when empty. */
export type KeptThings = ReadonlySet<string>;

/** How many units a recipe may take of a source. */
function takeable(source: WorldEntity, kept?: KeptThings): number {
  const free = spare(source);
  if (!kept?.has(source.objectId) || source.resource?.capacity !== undefined) return free;
  return Math.max(0, Math.min(free, (source.resource?.quantity ?? 0) - 1));
}

/**
 * The most things made by dividing and making that a world holds at once. Decision: under a tenth of
 * `WORLD_MAX_THINGS`, so nobody who keeps dividing takes the room that births and buildings need.
 */
export const MADE_AMOUNTS_MAX = 1024;

/** How many made things the world holds, those outside the act's place too. */
export const madeInWorld = (state: WorldState): number =>
  state.entities.filter((entry) => entry.made).length + (executing.place?.elsewhere.made ?? 0);

/**
 * Whether an amount is cracked, or mended heavier: with whole ones it would be as new for nothing, and
 * the one weight it has would be all of theirs. What only holds units, as a purse does, never is.
 */
function flawed(entity: WorldEntity): boolean {
  const damage = wornBy(entity);
  return damage?.mass !== undefined || (damage?.step ?? "whole") !== "whole";
}

/**
 * Whether one thing more can be made where `entity` is, when the same act makes `more` besides.
 * Pending births keep their room, as `world.entity-limit@1` keeps it for the world's own commands.
 */
function roomBeside(state: WorldState, entity: WorldEntity, more = 0): boolean {
  if (madeInWorld(state) + more >= MADE_AMOUNTS_MAX) return false;
  if (thingsInWorld(state) + gestatingCount(state) + more >= WORLD_MAX_THINGS) return false;
  const holder = state.entities.find((entry) => entry.objectId === entity.containment?.containerId);
  return (
    holder?.containment === undefined ||
    children(state, holder.objectId).length < holder.containment.capacity
  );
}

/** Part of an amount becomes a thing of its own, beside the rest: the `nth` its act makes, from 0. */
export function divideAmount(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  { objectId, quantity }: { readonly objectId: string; readonly quantity: number },
  nth = 0,
): Ruled<"amount.divided"> {
  const from = counted(policy, state, objectId);
  if (from === undefined) return refuse("payload.objectId", "That does not come in an amount.");
  const { entity, kind, count } = from;
  if (!kind.splits) return refuse("payload.objectId", `The ${kind.many} cannot be split up.`);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity >= count)
    return refuse("payload.quantity", "Take a whole number, and fewer than there are.");
  if (!roomBeside(state, entity, nth))
    return refuse("payload.objectId", "There is no room there to divide it.");
  const physics = entity.physics === undefined ? substanceOf(kind, policy.amounts) : undefined;
  return {
    ok: true,
    change: {
      type: "amount.divided",
      payload: {
        fromObjectId: entity.objectId,
        objectId: madeAmountId(state, kind.kind, nth),
        kind: kind.kind,
        quantity,
        archetypeId: kind.archetypeId,
        ...(physics && { physics }),
      },
    },
  };
}

/** One leaves its group, with a name nobody else in the world has. */
export function singleOut(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  objectId: string,
): Ruled<"amount.divided"> {
  const divided = divideAmount(policy, state, { objectId, quantity: 1 });
  if (!divided.ok)
    return divided.path === "payload.quantity"
      ? refuse("payload.objectId", "There is no group there to leave.")
      : divided;
  const kind = amountKind(policy, divided.change.payload.kind)!;
  const taken = new Set(state.entities.map(({ individual }) => individual?.name));
  // Decision: once every name is taken the last is given again; ids, not names, tell them apart.
  const free = (each: string) => !taken.has(each) && !executing.place?.elsewhere.individual(each);
  const name = kind.names?.find(free) ?? kind.names?.at(-1) ?? kind.one;
  const { type, payload } = divided.change;
  return { ok: true, change: { type, payload: { ...payload, name } } };
}

/** All of one amount goes into another of its kind where it is. */
export function joinAmounts(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  { fromObjectId, toObjectId }: { readonly fromObjectId: string; readonly toObjectId: string },
): Ruled<"amount.joined"> {
  if (isAsh(state, fromObjectId)) return refuse("payload.fromObjectId", burnedReason);
  if (isAsh(state, toObjectId)) return refuse("payload.toObjectId", burnedReason);
  const from = counted(policy, state, fromObjectId);
  const to = counted(policy, state, toObjectId);
  if (from === undefined || from.count === 0)
    return refuse("payload.fromObjectId", "There is no amount there to add.");
  if (to === undefined || fromObjectId === toObjectId || to.kind !== from.kind)
    return refuse("payload.toObjectId", "Only an amount of the same kind can take it.");
  if (from.entity.actor !== undefined || children(state, fromObjectId).length > 0)
    return refuse("payload.fromObjectId", "That cannot be put in with others.");
  if (from.entity.useCondition?.broken || from.entity.useCondition?.consumed || flawed(from.entity))
    return refuse("payload.fromObjectId", "It is not whole enough to go with the others.");
  if (to.entity.useCondition?.broken || to.entity.useCondition?.consumed || flawed(to.entity))
    return refuse("payload.toObjectId", "What is there is not whole enough to add to.");
  if (to.entity.individual !== undefined)
    return refuse("payload.toObjectId", "One alone is not a group; join it to a group instead.");
  if (to.entity.spaceId !== from.entity.spaceId)
    return refuse("payload.toObjectId", "They are not in the same place.");
  const limit = to.entity.resource?.capacity;
  const quantity = limit === undefined ? from.count : Math.min(from.count, limit - to.count);
  if (quantity < from.count && !from.kind.splits)
    return refuse("payload.toObjectId", "It cannot fit the whole amount.");
  if (quantity <= 0 || !Number.isSafeInteger(to.count + quantity))
    return refuse("payload.toObjectId", "It can hold no more.");
  const { individual } = from.entity;
  return {
    ok: true,
    change: {
      type: "amount.joined",
      payload: {
        fromObjectId: from.entity.objectId,
        toObjectId: to.entity.objectId,
        kind: from.kind.kind,
        quantity,
        ...(individual !== undefined && { name: individual.name }),
      },
    },
  };
}

/** A recipe carried out `times` over, using up what is in `sources`, in their order. */
export function makeAmount(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  {
    actorId,
    recipeId,
    times,
    sources,
    into,
    kept,
  }: {
    readonly actorId: string;
    readonly recipeId: string;
    readonly times: number;
    readonly sources: readonly WorldEntity[];
    readonly into?: WorldEntity | undefined;
    readonly kept?: KeptThings;
  },
): Ruled<"amount.made"> {
  const recipe = policy.amounts?.recipes?.find((entry) => entry.id === recipeId);
  if (recipe === undefined)
    return refuse("payload.recipeId", "Nobody here knows how to make that.");
  const { kind } = recipe.makes;
  const quantity = recipe.makes.quantity * times;
  const whole = [quantity, ...recipe.uses.map((need) => need.quantity * times)];
  if (!Number.isSafeInteger(times) || times < 1 || !whole.every(Number.isSafeInteger))
    return refuse("payload.times", "Make it a whole number of times.");
  const used: { objectId: ObjectId; kind: string; quantity: number }[] = [];
  for (const need of recipe.uses) {
    let lacking = need.quantity * times;
    for (const source of sources) {
      if (lacking === 0) break;
      if (source.resource?.kind !== need.kind || isAsh(state, source.objectId)) continue;
      const taken = Math.min(lacking, takeable(source, kept));
      if (taken === 0) continue;
      used.push({ objectId: source.objectId, kind: need.kind, quantity: taken });
      lacking -= taken;
    }
    if (lacking > 0) {
      const unit = amountKind(policy, need.kind)?.many ?? need.kind;
      return refuse("payload.fromObjectIds", `${recipe.name} takes ${lacking} more ${unit}.`);
    }
  }
  if (into !== undefined) {
    if (isAsh(state, into.objectId)) return refuse("payload.intoObjectId", burnedReason);
    if (into.resource?.kind !== kind || into.individual !== undefined)
      return refuse("payload.intoObjectId", "That cannot hold what is made.");
    if (!roomFor(state, into, quantity) || sources.includes(into) || flawed(into))
      return refuse("payload.intoObjectId", "That can take no more.");
    const made = { objectId: into.objectId, kind, quantity };
    return {
      ok: true,
      change: { type: "amount.made", payload: { actorId, recipeId, times, used, made } },
    };
  }
  const declared = amountKind(policy, kind);
  if (declared === undefined)
    return refuse("payload.intoObjectId", `You need something to hold the ${kind}.`);
  const beside = state.entities.find((entry) => entry.objectId === used[0]!.objectId)!;
  if (!roomBeside(state, beside))
    return refuse("payload.fromObjectIds", "There is no room there to make it.");
  const objectId = madeAmountId(state, kind);
  const physics = substanceOf(declared, policy.amounts);
  const { archetypeId } = declared;
  const made = { objectId, kind, quantity, archetypeId, ...(physics && { physics }) };
  return {
    ok: true,
    change: { type: "amount.made", payload: { actorId, recipeId, times, used, made } },
  };
}

/** The most times `sources` have enough for `recipe` and `into`, if anything, has room for it. */
export function mostTimes(
  { uses, makes }: AmountRecipe,
  sources: readonly WorldEntity[],
  into?: WorldEntity,
  kept?: KeptThings,
): number {
  const room =
    (into?.resource?.capacity ?? Number.MAX_SAFE_INTEGER) - (into?.resource?.quantity ?? 0);
  return Math.min(
    Math.floor(room / makes.quantity),
    ...uses.map(({ kind, quantity }) => {
      const held = sources.reduce(
        (sum, source) => (source.resource?.kind === kind ? sum + takeable(source, kept) : sum),
        0,
      );
      return Math.floor(Math.min(held, Number.MAX_SAFE_INTEGER) / quantity);
    }),
  );
}

/** Whether `holder` can take the units: food kept to spoil takes one batch at a time. */
function roomFor(state: WorldState, holder: WorldEntity, quantity: number): boolean {
  const held = holder.resource?.quantity ?? 0;
  return (
    Number.isSafeInteger(held + quantity) &&
    held + quantity <= (holder.resource?.capacity ?? Number.MAX_SAFE_INTEGER) &&
    (held === 0 || !state.ecology?.perishables.some((entry) => entry.objectId === holder.objectId))
  );
}

/** What a declared rule makes or uses up in the turn it has now. */
export function settleAmount(
  state: WorldState,
  payload: ContainmentPayload<"amount.settle">,
): Ruled<"amount.settled"> {
  const { objectId, kind, change, quantity, perObjectId, when } = payload;
  const holder = state.entities.find((entry) => entry.objectId === objectId);
  if (holder === undefined || !active(holder))
    return refuse("payload.objectId", "Nothing is there.");
  if (isAsh(state, objectId)) return refuse("payload.objectId", burnedReason);
  if (perObjectId && isAsh(state, perObjectId)) return refuse("payload.perObjectId", burnedReason);
  if (holder.resource?.kind !== kind) return refuse("payload.kind", "That holds something else.");
  const { phase, temperatureBand } = state.environment ?? {};
  if (
    (when?.burning && !holder.burning) ||
    (when?.phases && !when.phases.includes(phase ?? "")) ||
    (when?.temperatures && !when.temperatures.includes(temperatureBand ?? ""))
  )
    return refuse("payload.when", "It is not the time for it.");
  const per = state.entities.find((entry) => entry.objectId === perObjectId);
  const units =
    perObjectId === undefined ? 1 : per && active(per) ? (per.resource?.quantity ?? 0) : 0;
  const due = quantity * units;
  if (units === 0 || !Number.isSafeInteger(due))
    return refuse("payload.perObjectId", "There is nobody to settle it for.");
  if (change === "make" && (holder.individual || flawed(holder) || !roomFor(state, holder, 0)))
    return refuse("payload.objectId", "That can take no more.");
  const room =
    change === "use"
      ? spare(holder)
      : (holder.resource.capacity ?? Number.MAX_SAFE_INTEGER) - holder.resource.quantity;
  const settled = Math.min(due, room);
  return {
    ok: true,
    change: {
      type: "amount.settled",
      payload: {
        objectId: holder.objectId,
        kind,
        change,
        quantity: settled,
        short: due - settled,
        ...(when?.burning &&
          change === "use" &&
          settled === holder.resource.quantity && { extinguish: true as const }),
      },
    },
  };
}

/**
 * The path, among `fields`, that stops a declared kind passing from one holder to another as food and
 * water may: a kind that cannot be split goes only whole, one who acts stays, and nothing goes into an
 * individual, or into or out of one that is cracked or mended heavier.
 */
export function passAmountPath<Field extends string>(
  policy: Pick<WorldBehaviorPolicy, "amounts">,
  state: WorldState,
  passed: { readonly from?: string; readonly to?: string; readonly quantity: number },
  fields: { readonly from: Field; readonly to: Field; readonly quantity: Field },
): Field | undefined {
  const find = (id: string | undefined) => state.entities.find((entry) => entry.objectId === id);
  if (passed.from && isAsh(state, passed.from)) return fields.from;
  if (passed.to && isAsh(state, passed.to)) return fields.to;
  const from = find(passed.from);
  const to = find(passed.to);
  if (
    to?.resource?.capacity !== undefined &&
    passed.quantity > to.resource.capacity - to.resource.quantity
  )
    return fields.quantity;
  const kind = amountKind(policy, from?.resource?.kind);
  if (from !== undefined && kind !== undefined) {
    if (!kind.splits && passed.quantity !== from.resource!.quantity) return fields.quantity;
    if (passed.quantity > spare(from)) return fields.quantity;
    if (to !== undefined && flawed(from)) return fields.from;
  }
  return to && (to.individual !== undefined || flawed(to)) ? fields.to : undefined;
}
