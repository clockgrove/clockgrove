// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { dividedClaims, withClaims } from "./claims.js";
import {
  battleConditionSchema,
  materialQuantitySchema,
  type PhysicsState,
  physicsSchema,
  RESOURCE_KINDS,
  resourceKindSchema,
} from "./components/catalog/index.js";
import { settleArrivals } from "./ecology/ecology.js";
import { ELEMENT_CLASSES, spillContents, withoutMaterials } from "./elements.js";
import { findEntity, withEntities } from "./entity-list.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import type { ContainmentEventData } from "./events/containment-events.js";
import { note, refusedBy, together } from "./faults.js";
import { hasMaterial, materialId, materialSurface, poursSchema } from "./matter.js";
import { isOwnershipPass, type OwnershipPass } from "./ownership.js";
import { sha256Hex } from "./sha256.js";
import { withoutThing } from "./without-thing.js";
import type { WorldBehaviorPolicy, WorldEntity, WorldState } from "./world.js";

const words = (longest: number) =>
  z
    .string()
    .min(1)
    .max(longest)
    .refine((value) => value.trim() === value);
const positive = materialQuantitySchema.refine((value) => value > 0);
const distinct = <T>(key: (value: T) => string) => ({
  check: (values: readonly T[]) => new Set(values.map(key)).size === values.length,
});

/** What one an act made is made of; its mass is the kind's own. */
const substanceSchema = z
  .strictObject({
    material: words(512),
    shape: z.enum(["box", "sphere", "capsule"]),
    breakable: z.boolean(),
  })
  .readonly();

// Decision: the list and name bounds the policy's other sections use, so an act's look-ups stay small.
const kindSchema = z
  .strictObject({
    kind: resourceKindSchema.refine((kind) => !isBuiltInKind(kind), "food and water are built in"),
    /** The unit in words: "log" and "logs". */
    one: words(64),
    many: words(64),
    description: words(1000).optional(),
    /** Grams each unit weighs. */
    mass: materialQuantitySchema,
    /** Whether part of an amount may leave the rest. */
    splits: z.boolean(),
    /** The pinned archetype of an amount of this kind that an act makes. */
    archetypeId: words(512),
    /** Names for one who leaves its group; the first that nobody here has is given. */
    names: z.array(words(64)).min(1).max(64).optional(),
    /** How many units one blow takes; one, unless given. */
    lostPerBlow: positive.optional(),
    /** What a visitor may do with a tool to an amount an act made. */
    uses: z
      .array(z.enum(["strike", "pry", "open", "consume"]))
      .max(4)
      .optional(),
    /** What a unit is to a character, where no fact of the thing says: its food, or a bandage. */
    food: words(120).optional(),
    feeds: positive.max(10_000).optional(),
    serves: z.literal("bandage").optional(),
    /** What a tool meets in one an act made of things that have no substance of their own. */
    physics: substanceSchema.optional(),
  })
  .refine(({ uses, physics }) => !uses?.length || physics !== undefined, {
    path: ["physics"],
    message: "what a tool may be used on needs a substance",
  })
  .refine(({ physics, mass }) => physics === undefined || mass > 0, {
    path: ["mass"],
    message: "a substance weighs something",
  })
  .readonly();
const recipeSchema = z
  .strictObject({
    id: words(512),
    name: words(512),
    uses: z
      .array(z.strictObject({ kind: resourceKindSchema, quantity: positive }).readonly())
      .min(1)
      .max(16)
      .refine(distinct<{ kind: string }>(({ kind }) => kind).check),
    makes: z.strictObject({ kind: resourceKindSchema, quantity: positive }).readonly(),
  })
  .readonly();
// Orders can change any rating by at most its full range in one encounter.
const rating = z.int().min(0).max(10);
const shift = z.int().min(-10).max(10);
const order = z
  .strictObject({
    id: words(64),
    force: shift,
    protection: rating,
    tiredness: shift,
    supplies: shift,
    ground: shift,
    cover: shift,
  })
  .readonly();
const consequence = z
  .strictObject({
    opponentSupplies: shift,
  })
  .readonly();
const side = z
  .strictObject({
    objectId: words(512).optional(),
    kind: resourceKindSchema.optional(),
    orders: z
      .array(order)
      .min(1)
      .max(64)
      .refine(distinct<{ id: string }>(({ id }) => id).check)
      .readonly(),
    wipeout: consequence.optional(),
    retreat: z
      .strictObject({
        atMost: positive,
        outcome: z.enum(["flee", "surrender"]),
        opponentSupplies: shift,
      })
      .readonly()
      .optional(),
  })
  .refine((s) => !!s.objectId !== !!s.kind, "choose an object or a kind")
  .readonly();
const clash = z
  .strictObject({
    id: words(512).refine((id) => !id.startsWith("[")),
    spaceId: words(512).optional(),
    terrain: z
      .array(z.strictObject({ spaceId: words(512), ground: rating, cover: rating }).readonly())
      .max(64)
      .refine(distinct<{ spaceId: string }>(({ spaceId }) => spaceId).check)
      .readonly()
      .optional(),
    left: side,
    right: side,
    chance: z.literal("even").optional(),
  })
  .refine(
    ({ left, right }) => !left.objectId || left.objectId !== right.objectId,
    "two different groups required",
  )
  .readonly();
export type Clash = z.infer<typeof clash>;
const materialsSchema = z
  .array(
    z
      .strictObject({
        id: materialId,
        hardness: z.int().nonnegative().optional(),
        brittle: z.int().nonnegative().optional(),
        bears: materialQuantitySchema.optional(),
        wear: positive.optional(),
        rigid: z.boolean().optional(),
        frictionMilli: z.int().min(0).max(2000).optional(),
        restitutionMilli: z.int().min(0).max(1000).optional(),
        element: z.enum(ELEMENT_CLASSES.map((row) => row.name)).optional(),
        mendedBy: z
          .array(materialId)
          .min(1)
          .max(64)
          .refine((ids) => new Set(ids).size === ids.length)
          .readonly()
          .optional(),
      })
      .readonly(),
  )
  .max(64)
  .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length)
  .readonly();

const amountsSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    materials: materialsSchema.optional(),
    pours: poursSchema.optional(),
    kinds: z
      .array(kindSchema)
      .max(64)
      .refine(distinct<{ kind: string }>(({ kind }) => kind).check),
    clashes: z
      .array(clash)
      .max(64)
      .refine(distinct<Clash>(({ id }) => id).check)
      .optional(),
    recipes: z
      .array(recipeSchema)
      .max(64)
      .refine(distinct<{ id: string }>(({ id }) => id).check)
      .optional(),
  })
  .readonly();

/** A kind of stuff or creature that comes in amounts, as a pack declares it. */
export type AmountKind = z.infer<typeof kindSchema>;
/** What is used up, by whole units, to make something. */
export type AmountRecipe = z.infer<typeof recipeSchema>;
/** The kinds a world's things come in, besides the food and water every world has. */
export type AmountsPolicy = z.infer<typeof amountsSchema>;

/** One who left a group and has a name; what happened to it since is the journal of its id. */
export const individualSchema = z.strictObject({ name: words(64) }).readonly();
export type IndividualState = z.infer<typeof individualSchema>;

/** How many units a blow, a use or a death took. */
export type AmountLoss = Readonly<{ kind: string; quantity: number }>;

type Units = Readonly<{ objectId: ObjectId; kind: string; quantity: number }>;

export type AmountEventData =
  | Readonly<{
      type: "amount.divided";
      /** `quantity` units left `fromObjectId` as the new thing `objectId`; one with a `name` is an individual. */
      payload: Readonly<{
        fromObjectId: ObjectId;
        objectId: ObjectId;
        kind: string;
        quantity: number;
        archetypeId: string;
        name?: string;
        /** The substance its kind declares, when the rest has none to share. */
        physics?: PhysicsState;
      }>;
    }>
  | Readonly<{
      type: "amount.joined";
      /** As much of `fromObjectId` as fits went into `toObjectId`; `name` is that of an individual who rejoined. */
      payload: Readonly<{
        fromObjectId: ObjectId;
        toObjectId: ObjectId;
        kind: string;
        quantity: number;
        name?: string;
      }>;
    }>
  | Readonly<{
      type: "amount.made";
      payload: Readonly<{
        actorId: string;
        recipeId: string;
        times: number;
        used: readonly Units[];
        /** What was made. One with an `archetypeId` is a new thing, beside the first thing used. */
        made: Units & Readonly<{ archetypeId?: string; physics?: PhysicsState }>;
      }>;
    }>
  | Readonly<{
      type: "amount.settled";
      /** What a declared rule made or used up in its turn; `short` is how much it lacked. */
      payload: Units & Readonly<{ change: "make" | "use"; short: number; extinguish?: true }>;
    }>;
export const AMOUNT_EVENT_TYPES = Object.freeze([
  "amount.divided",
  "amount.joined",
  "amount.made",
  "amount.settled",
] as const);

type Transferred = Extract<ContainmentEventData, { type: "resource.transferred" }>;
/** A change of amounts a visitor's act or a trade's settlement may record. */
export type AmountChange = Exclude<AmountEventData, { type: "amount.settled" }> | Transferred;

const name = words(512);
const units = { objectId: name, kind: resourceKindSchema, quantity: positive };
/** One change of amounts as an event or a visitor's fact holds it. */
export const amountChangeSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("amount.divided"),
    payload: z.strictObject({
      ...units,
      fromObjectId: name,
      archetypeId: name,
      name: words(64).optional(),
      physics: physicsSchema.optional(),
    }),
  }),
  z.strictObject({
    type: z.literal("amount.joined"),
    payload: z.strictObject({
      fromObjectId: name,
      toObjectId: name,
      kind: resourceKindSchema,
      quantity: positive,
      name: words(64).optional(),
    }),
  }),
  z.strictObject({
    type: z.literal("amount.made"),
    payload: z.strictObject({
      actorId: name,
      recipeId: name,
      times: positive,
      used: z.array(z.strictObject(units)).min(1),
      made: z.strictObject({
        ...units,
        archetypeId: name.optional(),
        physics: physicsSchema.optional(),
      }),
    }),
  }),
  z.strictObject({
    type: z.literal("resource.transferred"),
    payload: z.strictObject({
      fromObjectId: name,
      toObjectId: name,
      kind: resourceKindSchema,
      quantity: positive,
    }),
  }),
]);
const loss = z
  .strictObject({
    ...units,
    order: words(64),
    outcome: z.enum(["stand", "wipeout", "flee", "surrender"]),
    after: battleConditionSchema,
    pressure: positive,
    protection: materialQuantitySchema,
    extra: z.boolean(),
  })
  .readonly();
const result = z
  .strictObject({
    id: name,
    spaceId: name,
    left: loss,
    right: loss,
  })
  .refine(({ left, right }) => left.objectId !== right.objectId && !(left.extra && right.extra))
  .readonly();

/** A clash is heard as amounts lost, without revealing strengths or tactical facts. */
export function clashOf(payload: unknown) {
  const raw = (payload as { fact?: { clash?: unknown } } | null)?.fact;
  if (!raw?.clash) return undefined;
  const fact = parseVisitorAmountFact(raw);
  const fight = fact?.clash;
  if (!fight) return undefined;
  const { left, right, spaceId } = fight;
  return {
    spaceId,
    says: `Two groups clash. The first loses ${left.quantity} (${left.kind}), the second ${right.quantity} (${right.kind}).`,
  };
}

/**
 * What a visitor's act on amounts records: every change it made. A journal from before trades settled as
 * one event has the offer it settled too (`tradeId`), and what that handed over in `passes`.
 */
export interface VisitorAmountFact {
  readonly action: "amounts";
  readonly giverKind?: "character" | "persona";
  readonly personaId: string;
  readonly changes: readonly AmountChange[];
  readonly clash?: z.infer<typeof result>;
  readonly tradeId?: string;
  /** Whose a new thing became by it: its maker's. */
  readonly passes?: readonly OwnershipPass[];
}
// Decision: no act on amounts makes more than two changes.
const factSchema = z
  .strictObject({
    action: z.literal("amounts"),
    giverKind: z.enum(["character", "persona"]).optional(),
    personaId: name,
    changes: z.array(amountChangeSchema).max(2),
    clash: result.optional(),
    tradeId: name.optional(),
    passes: z.array(z.custom<OwnershipPass>(isOwnershipPass)).min(1).optional(),
  })
  .refine((f) => !f.clash || (!f.changes.length && !f.tradeId && !f.passes));
/** A recorded visitor amounts fact, or undefined when `value` is not one. */
export function parseVisitorAmountFact(value: unknown): VisitorAmountFact | undefined {
  const parsed = factSchema.safeParse(value);
  return parsed.success ? (parsed.data as unknown as VisitorAmountFact) : undefined;
}

/** Whether every world has the kind: food or water. */
export function isBuiltInKind(kind: string): kind is (typeof RESOURCE_KINDS)[number] {
  return (RESOURCE_KINDS as readonly string[]).includes(kind);
}

export function amountKind(
  policy: Pick<WorldBehaviorPolicy, "amounts">,
  kind: string | undefined,
): AmountKind | undefined {
  return policy.amounts?.kinds.find((entry) => entry.kind === kind);
}

/** Whether the declared amounts, if any, are well formed: else no kind is unknown. */
export const amountsRead = (policy: Pick<WorldBehaviorPolicy, "amounts">): boolean =>
  policy.amounts === undefined || amountsSchema.safeParse(policy.amounts).success;

/** Checks the section itself, and that every kind another section names is one the world has. */
export function validateAmounts(
  policy: WorldBehaviorPolicy,
  archetypes: readonly string[],
  /** Sections of the policy refused already: nothing is held to them. */
  unread: ReadonlySet<string> = new Set(),
): void {
  together<void>((attempt) => {
    const refuse = (path: string, reason: string) =>
      note(attempt, new EnvironmentValidationError(path, reason));
    const issues = Object.hasOwn(policy, "amounts")
      ? (amountsSchema.safeParse(policy.amounts).error?.issues ?? [])
      : [];
    for (const { path, message } of issues)
      refuse(["policy.amounts", ...path.map(String)].join("."), message);
    const refused = refusedBy(issues);
    if (!refused("materials") && Array.isArray(policy.amounts?.materials)) {
      policy.amounts.materials.forEach((row, i) =>
        row.mendedBy?.forEach((id: string, j: number) => {
          if (!hasMaterial(id, policy.amounts))
            refuse(`policy.amounts.materials.${i}.mendedBy.${j}`, `unknown material ${id}`);
        }),
      );
    }
    const kindsRead = !refused("kinds") && Array.isArray(policy.amounts?.kinds ?? []);
    if (Array.isArray(policy.amounts?.kinds))
      policy.amounts.kinds.forEach((kind, index) => {
        if (
          !refused("kinds", index) &&
          !refused("materials") &&
          kind.physics &&
          !hasMaterial(kind.physics.material, policy.amounts)
        )
          refuse(
            `policy.amounts.kinds.${index}.physics.material`,
            `${kind.kind} names unknown material ${kind.physics.material}`,
          );
        if (!refused("kinds", index) && !archetypes.includes(kind.archetypeId))
          refuse(`policy.amounts.kinds.${index}.archetypeId`, "must name a pinned archetype");
      });
    const known = (kind: string, path: string) => {
      if (kindsRead && !isBuiltInKind(kind) && amountKind(policy, kind) === undefined)
        refuse(path, `${kind} is not a kind this world declares`);
    };
    /** The entries of a section's list that were read, each on its own. */
    const eachOf = <T>(list: readonly T[] | undefined, check: (entry: T, index: number) => void) =>
      list?.forEach((entry, index) => attempt(() => check(entry, index)));
    eachOf(policy.amounts?.clashes, (fight, index) => {
      if (refused("clashes", index)) return;
      for (const key of ["left", "right"] as const) {
        const kind = fight[key].kind;
        if (kind && kindsRead && !amountKind(policy, kind))
          refuse(`policy.amounts.clashes.${index}.${key}.kind`, "expected a declared group kind");
      }
    });
    eachOf(policy.amounts?.recipes, ({ uses, makes }, index) => {
      if (refused("recipes", index)) return;
      for (const { kind } of [...uses, makes]) known(kind, `policy.amounts.recipes.${index}`);
    });
    if (!unread.has("boundaryExchanges"))
      eachOf(policy.boundaryExchanges, ({ kind, payment }, index) => {
        known(kind, `policy.boundaryExchanges[${index}].kind`);
        if (payment) known(payment.kind, `policy.boundaryExchanges[${index}].payment.kind`);
      });
    if (unread.has("processes")) return;
    eachOf(policy.processes, ({ command }, index) => {
      const path = `policy.processes[${index}].command.payload`;
      known(command.payload.kind, `${path}.kind`);
      if (command.type !== "amount.settle" || command.payload.when === undefined) return;
      const { phases = [], temperatures = [] } = command.payload.when;
      const { environment } = policy;
      if (unread.has("environment")) return;
      if (phases.some((phase) => !environment?.phases?.some((entry) => entry.name === phase)))
        refuse(`${path}.when.phases`, "must name phases of the environment");
      if (
        temperatures.some(
          (band) => !environment?.weatherSegments?.some((entry) => entry.temperatureBand === band),
        )
      )
        refuse(`${path}.when.temperatures`, "must name temperatures of the environment's weather");
    });
  });
}

/** The first path where a thing of `state` is of a kind the policy does not know, else undefined. */
export function amountsDisagreement(
  policy: Pick<WorldBehaviorPolicy, "amounts">,
  state: Pick<WorldState, "entities">,
): string | undefined {
  const index = state.entities.findIndex(({ resource, individual }) => {
    const declared = resource !== undefined && amountKind(policy, resource.kind) !== undefined;
    return (
      (resource !== undefined && !declared && !isBuiltInKind(resource.kind)) ||
      (individual !== undefined && !declared)
    );
  });
  return index < 0 ? undefined : `state.entities[${index}].resource.kind`;
}

/** The physics of what an act makes of `kind`, when its kind declares a substance. */
export function substanceOf(
  { mass, physics }: AmountKind,
  amounts?: AmountsPolicy,
): PhysicsState | undefined {
  if (!physics) return;
  const surface = materialSurface(physics.material, amounts);
  return { ...physics, mass, movable: true, ...(surface && { surface }) };
}

/** The units of a declared kind that die with `entity`, a group that acts; nobody's food or water. */
export function lostWith({ resource }: WorldEntity): AmountLoss | undefined {
  return resource === undefined || resource.quantity === 0 || isBuiltInKind(resource.kind)
    ? undefined
    : { kind: resource.kind, quantity: resource.quantity };
}

/** The id of the `nth` amount an act on `state` makes. Each change has a revision of its own. */
export function madeAmountId(state: WorldState, kind: string, nth = 0): ObjectId {
  const { tenantId, worldId, timelineId, partitionId, revision } = state;
  const text = JSON.stringify([tenantId, worldId, timelineId, partitionId, `${revision}`, nth]);
  const digest = sha256Hex(new TextEncoder().encode(text)).slice(0, 16);
  return `amount.${kind}.${digest}` as ObjectId;
}

/** `state` without those of `ids` that an act made and that nothing is left of. */
export function withoutSpent(state: WorldState, ids: readonly string[]): WorldState {
  let next = state;
  for (const id of ids) {
    const thing = findEntity(next.entities, id);
    if (thing?.made && thing.resource?.quantity === 0) {
      if (next.elements?.things[id])
        next = withoutMaterials(spillContents(next, id, thing.spaceId), new Set([id]));
      next = withoutThing(next, thing.objectId);
    }
  }
  return next;
}

function bad(field: string, message: string): never {
  throw new EnvironmentValidationError(`event.${field}`, message);
}

/** The things after `delta` units of `kind` went into, or out of, `objectId`. */
function changed(
  entities: readonly WorldEntity[],
  { objectId, kind }: Omit<Units, "quantity">,
  delta: number,
  cause?: "use" | "pour" | "spend",
): readonly WorldEntity[] {
  const entity = findEntity(entities, objectId);
  if (entity?.resource?.kind !== kind) bad("kind", "incompatible amount");
  const quantity = entity.resource.quantity + delta;
  if (
    !Number.isSafeInteger(quantity) ||
    quantity < 0 ||
    quantity > (entity.resource.capacity ?? Number.MAX_SAFE_INTEGER)
  )
    bad("quantity", "impossible amount");
  const resource = withResourceQuantity(
    entity.resource,
    quantity,
    (cause === "use" || cause === "spend") && !!entity.burning,
  );
  return withEntities(entities, [
    [
      objectId,
      cause === "pour" || cause === "spend" ? afterPour(entity, resource) : { ...entity, resource },
    ],
  ]);
}

/** A pour or a recipe spends the flame in the same journal step as its last fuel. */
export function afterPour(
  entity: WorldEntity,
  resource: NonNullable<WorldEntity["resource"]>,
): WorldEntity {
  if (entity.burning && resource.quantity === 0) {
    const { burning: _, light: _light, ...empty } = entity;
    return { ...empty, resource };
  }
  return { ...entity, resource };
}

/** A net refill rearms the warning even if the new level is still low. */
export function withResourceQuantity(
  current: NonNullable<WorldEntity["resource"]>,
  quantity: number,
  burningUse = false,
): NonNullable<WorldEntity["resource"]> {
  const { lowReported, ...resource } = current;
  const warned =
    quantity <= current.quantity &&
    quantity > 0 &&
    (lowReported ||
      (burningUse &&
        quantity < current.quantity &&
        resource.lightNotices &&
        quantity <= resource.lightNotices.lowAt));
  return { ...resource, quantity, ...(warned && { lowReported: true as const }) };
}

/** Only a custom resource outside a holder or fragment can be the thing itself. */
export function canBeAmount({ resource, damage }: WorldEntity): boolean {
  return !!resource && !isBuiltInKind(resource.kind) && !damage?.piece && !damage?.holder;
}

/** The damage each unit of a group shows: how often it was used as a tool stays the group's. */
export function wornBy(thing: WorldEntity): WorldEntity["damage"] {
  const { damage } = thing;
  if (!damage || !canBeAmount(thing)) return undefined;
  const { uses: _, ...worn } = damage;
  return worn;
}

/** A new amount where `beside` is, in the same container if it is in one. */
function placed(
  entities: readonly WorldEntity[],
  beside: WorldEntity,
  { objectId, kind, quantity }: Units,
  {
    archetypeId,
    name,
    physics,
    partOf,
  }: {
    readonly archetypeId: string;
    readonly name?: string;
    readonly physics?: PhysicsState;
    readonly partOf?: ObjectId;
  },
): readonly WorldEntity[] {
  if (findEntity(entities, objectId) !== undefined) bad("objectId", "not a new amount");
  const containerId = beside.containment?.containerId;
  const made: WorldEntity = {
    objectId,
    spaceId: beside.spaceId,
    archetypeId,
    pose: beside.pose,
    containment: { kind: "object", capacity: 1, ...(containerId !== undefined && { containerId }) },
    resource: {
      kind,
      quantity,
      ...(partOf && beside.resource?.battle && { battle: beside.resource.battle }),
    },
    made: true,
    ...(partOf !== undefined && { partOf }),
    ...(name !== undefined && { individual: { name } }),
    ...(physics !== undefined && { physics }),
  };
  return withEntities(entities, [[objectId, made]]);
}

/**
 * The state after one recorded change of amounts, whoever made it, at its own time and revision.
 * What an act made and nothing is left of is gone from it.
 */
export function changeAmounts(
  state: WorldState,
  change: AmountEventData | Transferred,
): WorldState {
  const { entities, spent } = changedThings(state, change);
  const moved = change.type === "resource.transferred" ? change.payload : undefined;
  // Food moved to another holder is as old there as it was.
  const arrivedAt = state.ecology?.perishables.find(
    ({ objectId }) => objectId === moved?.fromObjectId,
  )?.arrivedAt;
  const ecology = settleArrivals(
    state.ecology,
    state.entities,
    entities,
    state.simulationTime,
    moved && arrivedAt != null ? { objectId: moved.toObjectId, arrivedAt } : undefined,
  );
  let next = { ...state, entities, ...(ecology && { ecology }) };
  // A part is as wet, hot or burned as the whole. What a vessel holds stays with the rest.
  if (change.type === "amount.divided" && state.elements) {
    const { fromObjectId, objectId } = change.payload;
    const { fuels, things } = state.elements;
    const reading = things[fromObjectId];
    if (reading) {
      const { holds: _holds, amount: _amount, ...part } = reading;
      const fuel = fuels.find((entry) => entry.id === fromObjectId)!;
      next = {
        ...next,
        elements: {
          ...state.elements,
          fuels: [...fuels, { ...fuel, id: objectId }],
          things: { ...things, [objectId]: part },
        },
      };
    }
  }
  // A part of a claimed thing is held by the same claim, and lapses with it unless tended apart.
  const claimed =
    change.type === "amount.divided" && state.claims !== undefined
      ? withClaims(
          next,
          dividedClaims(state.claims, change.payload.fromObjectId, change.payload.objectId),
        )
      : next;
  return withoutSpent(claimed, spent);
}

/** The things after `change`, and those it may have emptied. */
function changedThings(
  state: WorldState,
  { type, payload }: AmountEventData | Transferred,
): { readonly entities: readonly WorldEntity[]; readonly spent: readonly string[] } {
  const { entities } = state;
  const thing = (objectId: string) =>
    findEntity(entities, objectId) ?? bad("objectId", "missing amount");
  switch (type) {
    case "amount.divided": {
      const { fromObjectId, kind, quantity } = payload;
      if (quantity < 1 || (payload.name !== undefined && quantity !== 1))
        bad("quantity", "expected whole units, one for an individual");
      const from = thing(fromObjectId);
      const left = changed(entities, { objectId: fromObjectId, kind }, -quantity);
      // A part keeps the substance of the whole, and whose it is.
      const physics = from.physics ?? payload.physics;
      const partOf = from.partOf ?? from.objectId;
      const part = { ...payload, partOf, ...(physics && { physics }) };
      const { ownership } = from;
      // Units of a cracked group are cracked wherever they go.
      const damage = wornBy(from);
      const kept = {
        ...(ownership && { ownership }),
        ...(damage && { damage }),
      };
      const parted = placed(left, from, payload, part);
      return {
        entities: withEntities(parted, [
          [payload.objectId, { ...findEntity(parted, payload.objectId)!, ...kept }],
        ]),
        spent: [fromObjectId],
      };
    }
    case "resource.transferred":
    case "amount.joined": {
      const { fromObjectId, toObjectId, kind, quantity } = payload;
      if (quantity < 1 || fromObjectId === toObjectId) bad("quantity", "expected whole units");
      if (type === "amount.joined") {
        const source = thing(fromObjectId).resource;
        const target = thing(toObjectId).resource;
        const room =
          target?.capacity === undefined
            ? Number.MAX_SAFE_INTEGER
            : target.capacity - target.quantity;
        if (!source || Math.min(source.quantity, room) !== quantity)
          bad("quantity", "expected as much as fits");
      }
      const left = changed(entities, { objectId: fromObjectId, kind }, -quantity, "pour");
      return {
        entities: changed(left, { objectId: toObjectId, kind }, quantity),
        spent: [fromObjectId],
      };
    }
    case "amount.made": {
      const { used, made } = payload;
      const beside = thing(used[0]?.objectId ?? "");
      if ([...used, made].some(({ quantity }) => !Number.isSafeInteger(quantity) || quantity < 1))
        bad("quantity", "expected whole units");
      let next = entities;
      for (const each of used) next = changed(next, each, -each.quantity, "spend");
      const { archetypeId, physics } = made;
      return {
        entities:
          archetypeId === undefined
            ? changed(next, made, made.quantity)
            : placed(next, beside, made, { archetypeId, ...(physics && { physics }) }),
        spent: used.map(({ objectId }) => objectId),
      };
    }
    case "amount.settled": {
      const { quantity, short, change } = payload;
      if (quantity < 0 || !Number.isSafeInteger(short) || short < 0)
        bad("quantity", "expected whole units");
      const next = changed(
        entities,
        payload,
        change === "make" ? quantity : -quantity,
        change === "use" ? "use" : undefined,
      );
      if (!payload.extinguish) return { entities: next, spent: [payload.objectId] };
      const { burning, light: _light, ...empty } = findEntity(next, payload.objectId)!;
      if (!burning || change !== "use" || empty.resource?.quantity !== 0)
        bad("extinguish", "expected the last fuel of a burning thing");
      return {
        spent: [payload.objectId],
        entities: withEntities(next, [[payload.objectId, empty]]),
      };
    }
  }
}

const TENS = ["", "ten", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty"];

/**
 * How many there look to be, as the words before the unit. Decision: people see up to two at a glance,
 * a few up to five and several up to nine; larger groups they guess to the nearest ten, and from a
 * hundred they cannot count them.
 */
export function countInWords(count: number): string {
  if (count === 0) return "no";
  if (count === 1) return "one";
  if (count === 2) return "two";
  if (count <= 5) return "a few";
  if (count <= 9) return "several";
  if (count < 100) return `about ${[...TENS, "ninety", "a hundred"][Math.round(count / 10)]}`;
  return "countless";
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** An amount as a person sees it: "A few logs.", "About twenty logs.", "Logs, too many to count." */
export function amountInWords({ one, many }: Pick<AmountKind, "one" | "many">, count: number) {
  if (count >= 100) return `${capital(many)}, too many to count.`;
  return `${capital(countInWords(count))} ${count === 1 ? one : many}.`;
}
