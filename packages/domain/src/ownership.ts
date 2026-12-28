// package-export: *

import type { ObjectId, SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { hasCharacter } from "./characters.js";
import {
  type ClaimRule,
  type ClaimTerm,
  claimRuleSchema,
  claimTerm,
  endedClaims,
  isClaimTerm,
  tendedClaims,
  withClaims,
} from "./claims.js";
import { entitiesInside, findEntity, withEntities } from "./entity-list.js";
import { type GamePerson, onGameSide, sideHolding } from "./games.js";
import { type Holder, holderSchema } from "./visitor-body.js";
import type { WorldBehaviorPolicy, WorldEntity, WorldState } from "./world.js";

/** Whose a thing can be: a player's, by persona, a character's, or a household's. */
export type Owner = Holder | { readonly kind: "household"; readonly householdId: string };

/** How ownership came to be as it is; `pack` where an owner's yes is the first record of a declared thing. */
export const OWNERSHIP_CAUSES = [
  "pack",
  "claim",
  "made",
  "gift",
  "trade",
  "release",
  "lapse",
] as const;
export type OwnershipCause = (typeof OWNERSHIP_CAUSES)[number];

/** Whose a thing is, as a fact of the thing ([ownership](../docs/ownership.md)). */
export interface Ownership {
  /** Null once it is nobody's again. */
  readonly owner: Owner | null;
  readonly by: OwnershipCause;
  readonly since: SimTimeMs;
  /** Whom the owner lets do as they like with it, in the order of `holderKey`. */
  readonly allows?: readonly Holder[];
}

/** Decision: as many as may be told of one thing in a look, so a thing's row stays small. */
export const MAX_ALLOWED = 32;

const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
export const ownerSchema = z.discriminatedUnion("kind", [
  ...holderSchema.options,
  z.strictObject({ kind: z.literal("household"), householdId: name }).readonly(),
]);

type AnyHolder = z.infer<typeof holderSchema>;

/** One key to a holder, exact for any two. */
export const holderKey = (holder: AnyHolder): string =>
  holder.kind === "persona" ? `persona:${holder.personaId}` : `character:${holder.objectId}`;

const ascending = (holders: readonly AnyHolder[]): boolean =>
  holders.every((holder, at) => at === 0 || holderKey(holders[at - 1]!) < holderKey(holder));

export const ownershipSchema = z
  .strictObject({
    owner: ownerSchema.nullable(),
    by: z.enum(OWNERSHIP_CAUSES),
    since: z.bigint().min(0n),
    allows: z.array(holderSchema).min(1).max(MAX_ALLOWED).refine(ascending).optional(),
  })
  .refine(({ owner, allows }) => owner !== null || allows === undefined)
  .readonly();

/** The acts of an owner that may count as tending a claimed thing; claiming it always does. */
export const OWNING_TENDING = ["keep"] as const;
export type OwningClaimRule = ClaimRule<"stays", (typeof OWNING_TENDING)[number]>;

/** What a pack says of whose things are, before anyone acts. */
export interface OwnershipPolicy {
  readonly schemaVersion: 1;
  /** Whose each thing is. Null keeps it everyone's: no one may claim it. */
  readonly belongings?: readonly Readonly<{ objectId: string; owner: Owner | null }>[];
  readonly households?: readonly Readonly<{ id: string; members: readonly string[] }>[];
  /** The rooms where anyone may do as they like with anyone's things. */
  readonly open?: readonly string[];
  readonly claims?: OwningClaimRule;
}

const distinct = <T>(key: (value: T) => string) => ({
  check: (values: readonly T[]) => new Set(values.map(key)).size === values.length,
});
const policySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    belongings: z
      .array(z.strictObject({ objectId: name, owner: ownerSchema.nullable() }))
      .max(4096)
      .refine(distinct<{ objectId: string }>(({ objectId }) => objectId).check)
      .optional(),
    households: z
      .array(
        z.strictObject({
          id: name,
          members: z
            .array(name)
            .min(1)
            .max(64)
            .refine(distinct<string>((id) => id).check),
        }),
      )
      .max(256)
      .refine(distinct<{ id: string }>(({ id }) => id).check)
      .optional(),
    open: z
      .array(name)
      .max(256)
      .refine(distinct<string>((id) => id).check)
      .optional(),
    claims: claimRuleSchema(["stays"], OWNING_TENDING).optional(),
  })
  .readonly();

export function validateOwnershipPolicy(value: unknown): asserts value is OwnershipPolicy {
  const parsed = policySchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.map((key) =>
      typeof key === "number" ? `[${key}]` : `.${String(key)}`,
    );
    throw new DomainValidationError(
      `policy.ownership${path?.join("") ?? ""}`,
      issue?.message ?? "invalid ownership policy",
    );
  }
}

const declared = new WeakMap<OwnershipPolicy, ReadonlyMap<string, Owner | null>>();
function belongingsOf(policy: OwnershipPolicy | undefined): ReadonlyMap<string, Owner | null> {
  if (policy === undefined) return new Map();
  let known = declared.get(policy);
  if (known === undefined) {
    known = new Map(policy.belongings?.map(({ objectId, owner }) => [objectId, owner]));
    declared.set(policy, known);
  }
  return known;
}

/** Side title is derived from open games. It never becomes a permanent ownership record. */
export type EffectiveOwner = Owner | NonNullable<ReturnType<typeof sideHolding>>;

/** Whose a thing is, and what says so. */
export interface ThingOwner {
  readonly owner: EffectiveOwner | null;
  /** `kept` when nothing says but that a character has it on it, or is it. */
  readonly by: OwnershipCause | "kept";
  /** The thing that is so owned: this one, or what it is inside. */
  readonly on: ObjectId;
  readonly since?: SimTimeMs;
  readonly allows?: readonly Holder[];
}

/** The world as whose a thing is is read from it: its things, and who lives with whom. */
export type OwnedWorld = Pick<WorldState, "entities" | "lifecycle" | "games">;

/**
 * Whose a thing is: as its own record says, else as the pack says of it or of the amount it was
 * divided from; else its owner is that of what it is inside, and what a character has on it or holds is
 * that character's, as the character is its own. Undefined when nothing says.
 */
export function ownerOf(
  { entities, games }: OwnedWorld,
  policy: OwnershipPolicy | undefined,
  thingId: string,
): ThingOwner | undefined {
  const belongings = belongingsOf(policy);
  const passed = new Set<string>();
  let thing = findEntity(entities, thingId);
  while (thing !== undefined && !passed.has(thing.objectId)) {
    const on = thing.objectId;
    passed.add(on);
    if (games) {
      const side =
        sideHolding(games, "entity", on) ??
        (thing.partOf ? sideHolding(games, "entity", thing.partOf) : undefined) ??
        (thing.damage?.piece
          ? sideHolding(games, "entity", thing.damage.piece.origin ?? thing.damage.piece.from)
          : undefined);
      if (side) return { owner: side, by: "pack", on };
    }
    if (thing.ownership !== undefined) return { ...thing.ownership, on };
    for (const id of [on, thing.partOf]) {
      const owner = id === undefined ? undefined : belongings.get(id);
      if (owner !== undefined) return { owner, by: "pack", on };
    }
    if (hasCharacter(thing)) return { owner: { kind: "character", objectId: on }, by: "kept", on };
    const { heldBy } = thing;
    if (heldBy?.kind === "character")
      return {
        owner: sideHolding(games, "entity", heldBy.objectId) ?? heldBy,
        by: "kept",
        on: heldBy.objectId,
      };
    const holder: string | undefined = thing.containment?.containerId;
    thing = holder === undefined ? undefined : findEntity(entities, holder);
  }
  return undefined;
}

/** The id a deed or a list knows an owner by. */
export const ownerId = (owner: EffectiveOwner): string =>
  owner.kind === "side"
    ? JSON.stringify([owner.gameId, owner.sideId])
    : owner.kind === "persona"
      ? owner.personaId
      : owner.kind === "character"
        ? owner.objectId
        : owner.householdId;

export const sameOwner = (one: EffectiveOwner | null, other: EffectiveOwner | null): boolean =>
  one === other ||
  (one !== null && other !== null && one.kind === other.kind && ownerId(one) === ownerId(other));

/** Whether what is `owner`'s is `who`'s too: their own, or their household's. */
export function owns(
  { lifecycle, games }: Pick<WorldState, "lifecycle" | "games">,
  policy: OwnershipPolicy | undefined,
  owner: EffectiveOwner,
  who: Holder,
  actor?: Partial<GamePerson>,
): boolean {
  if (owner.kind === "side")
    return who.kind === "persona" && onGameSide(games, owner, who.personaId, actor);
  if (owner.kind !== "household") return owner.kind === who.kind && ownerId(owner) === ownerId(who);
  if (who.kind !== "character") return false;
  const { householdId } = owner;
  return (
    policy?.households?.some(
      ({ id, members }) => id === householdId && members.includes(who.objectId),
    ) === true ||
    lifecycle?.entries.some(
      (entry) => entry.objectId === who.objectId && entry.householdId === householdId,
    ) === true
  );
}

/** Whether whoever owns a thing said yes to `who`. */
export const isAllowed = ({ allows }: Pick<ThingOwner, "allows">, who: Holder): boolean =>
  allows?.some((one) => holderKey(one) === holderKey(who)) === true;

/**
 * Whose the thing is when `who` may not harm it: another's, who has not said yes, outside the rooms
 * the pack opens. Null is someone the world knows by no name: nothing is theirs, and no one said yes
 * to them. A body is no thing a room opens, and one that is its own is under the pack's rules
 * for bodies alone. Undefined when they may.
 */
export function withheldFrom(
  state: OwnedWorld,
  policy: OwnershipPolicy | undefined,
  thingId: string,
  who: Holder | null,
  actor?: Partial<GamePerson>,
): (ThingOwner & { readonly owner: EffectiveOwner }) | undefined {
  const found = ownerOf(state, policy, thingId);
  if (found === undefined || found.owner === null) return undefined;
  const { owner, on } = found;
  if (found.by === "kept" && on === thingId) return undefined;
  if (who !== null && (owns(state, policy, owner, who, actor) || isAllowed(found, who)))
    return undefined;
  const thing = findEntity(state.entities, thingId)!;
  if (!hasCharacter(thing) && policy?.open?.includes(thing.spaceId)) return undefined;
  return { ...found, owner };
}

/**
 * Whose the thing is when those who act on it together may not harm it: one of them, or their
 * household, owning it is a yes, and else each of them needs its owner's.
 */
export function withheldFromDoers(
  state: OwnedWorld,
  policy: OwnershipPolicy | undefined,
  thingId: string,
  doers: readonly Holder[],
  actor?: Partial<GamePerson>,
): ReturnType<typeof withheldFrom> {
  const [theirs] = doers.flatMap((who) => withheldFrom(state, policy, thingId, who, actor) ?? []);
  return theirs && !doers.some((who) => owns(state, policy, theirs.owner, who, actor))
    ? theirs
    : undefined;
}

/** One passing of a thing from one owner to another, as an event records it. */
export interface OwnershipPass {
  readonly objectId: ObjectId;
  readonly from: Owner | null;
  readonly owner: Owner | null;
  readonly by: Exclude<OwnershipCause, "pack" | "lapse">;
  /** The term of the claim it begins, under a pack's lapse rule. */
  readonly term?: ClaimTerm;
}

const passSchema = z
  .strictObject({
    objectId: name,
    from: ownerSchema.nullable(),
    owner: ownerSchema.nullable(),
    by: z.enum(["claim", "made", "gift", "trade", "release"]),
    term: z.custom<ClaimTerm>(isClaimTerm).optional(),
  })
  .readonly();

export function isOwnershipPass(value: unknown): value is OwnershipPass {
  return passSchema.safeParse(value).success;
}

/** The passing of `objectId` to `owner` as things are now, with the term the pack gives a player's. */
export function passTo(
  state: OwnedWorld,
  policy: OwnershipPolicy | undefined,
  objectId: ObjectId,
  owner: Owner | null,
  by: OwnershipPass["by"],
): OwnershipPass {
  const term = owner?.kind === "persona" ? claimTerm(policy?.claims, "claim") : undefined;
  const from = ownerOf(state, policy, objectId)?.owner ?? null;
  if (from?.kind === "side")
    throw new DomainValidationError("event.from", "a side title cannot be transferred");
  return { objectId, from, owner, by, ...(term && { term }) };
}

const owned = (state: WorldState, objectId: ObjectId, ownership: Ownership): WorldState => ({
  ...state,
  entities: withEntities(state.entities, [[objectId, { ...thingIn(state, objectId), ownership }]]),
});

function thingIn(state: WorldState, objectId: ObjectId): WorldEntity {
  const thing = findEntity(state.entities, objectId);
  if (thing === undefined) throw new DomainValidationError("event.objectId", "no such thing");
  return thing;
}

/** The state once a thing passed: whatever the last owner allowed or tended ends with them. */
export function applyOwnershipPass(state: WorldState, pass: OwnershipPass): WorldState {
  if (!isOwnershipPass(pass)) throw new DomainValidationError("event.passes", "invalid passing");
  const { objectId, owner, by, term } = pass;
  const since = state.simulationTime;
  const next = owned(state, objectId, { owner, by, since });
  const ended = endedClaims(state.claims, "thing", objectId);
  if (term === undefined || owner === null) return withClaims(next, ended);
  const tended = { place: "thing", id: objectId, tendedAt: since, act: "claim" } as const;
  return withClaims(next, tendedClaims(ended, { ...tended, tendedBy: ownerId(owner) }, term));
}

/** An owner's yes to someone, or its end. The first about a thing the pack declared records its owner. */
export interface OwnershipConsent {
  readonly objectId: ObjectId;
  readonly owner: Owner;
  readonly to: Holder;
  readonly allowed: boolean;
}

export function applyOwnershipConsent(state: WorldState, consent: OwnershipConsent): WorldState {
  const { objectId, owner, to, allowed } = consent;
  const held = thingIn(state, objectId).ownership;
  if (held !== undefined && !sameOwner(held.owner, owner))
    throw new DomainValidationError("event.owner", "only its owner allows it");
  const { allows = [], ...rest } = held ?? { owner, by: "pack", since: state.simulationTime };
  const others = allows.filter((one) => holderKey(one) !== holderKey(to));
  const next = (allowed ? [...others, to] : others).sort((left, right) =>
    holderKey(left) < holderKey(right) ? -1 : 1,
  );
  if (next.length > MAX_ALLOWED)
    throw new DomainValidationError("event.to", "too many are allowed already");
  return owned(state, objectId, { ...rest, ...(next.length > 0 && { allows: next }) });
}

/** The state once a claimed thing nobody tended is nobody's; one that is gone only ends its claim. */
export function lapseOwnership(state: WorldState, objectId: ObjectId): WorldState {
  const ended = withClaims(state, endedClaims(state.claims, "thing", objectId));
  const thing = findEntity(state.entities, objectId);
  if (thing === undefined || thing.lifecycle?.status === "retired") return ended;
  return owned(ended, objectId, { owner: null, by: "lapse", since: state.simulationTime });
}

/** What a player does about whose a thing is, as `visitor.commons` keeps it. */
export type OwningFact = { readonly personaId: WorldPersonaId } & (
  | ({ readonly action: "own-pass" } & OwnershipPass)
  | ({ readonly action: "own-allow" } & OwnershipConsent)
  | { readonly action: "own-keep"; readonly objectId: ObjectId; readonly term: ClaimTerm }
);

const factSchema = z.discriminatedUnion("action", [
  passSchema.unwrap().extend({ action: z.literal("own-pass"), personaId: name }),
  z.strictObject({
    action: z.literal("own-allow"),
    personaId: name,
    objectId: name,
    owner: ownerSchema,
    to: holderSchema,
    allowed: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("own-keep"),
    personaId: name,
    objectId: name,
    term: z.custom<ClaimTerm>(isClaimTerm),
  }),
]);

/** A recorded owning fact, or undefined when the fact is of some other act. */
export function parseOwningFact(value: unknown): OwningFact | undefined {
  const parsed = factSchema.safeParse(value);
  return parsed.success ? (value as OwningFact) : undefined;
}

export function applyOwningFact(state: WorldState, fact: OwningFact): WorldState {
  if (fact.action === "own-allow") return applyOwnershipConsent(state, fact);
  if (fact.action === "own-pass") {
    const { action: _action, personaId: _persona, ...pass } = fact;
    return applyOwnershipPass(state, pass);
  }
  const { objectId, personaId, term } = fact;
  thingIn(state, objectId);
  const tended = { place: "thing", id: objectId, tendedAt: state.simulationTime } as const;
  return withClaims(
    state,
    tendedClaims(state.claims, { ...tended, tendedBy: personaId, act: "keep" }, term),
  );
}

/** What a world event says of whose a thing is. */
export type OwnershipEventData =
  | Readonly<{ type: "ownership.passed"; payload: OwnershipPass }>
  | Readonly<{ type: "ownership.allowed"; payload: OwnershipConsent }>;

/** Where a pack's declaration names what the world has not, or undefined. */
export function ownershipDisagreement(
  policy: WorldBehaviorPolicy,
  has: { readonly thing: (id: string) => boolean; readonly space: (id: string) => boolean },
): string | undefined {
  const { belongings = [], households = [], open = [] } = policy.ownership ?? {};
  const homes = new Set(households.map(({ id }) => id));
  for (const [index, { objectId, owner }] of belongings.entries()) {
    const at = `belongings[${index}]`;
    if (!has.thing(objectId)) return `${at}.objectId`;
    if (owner?.kind === "character" && !has.thing(owner.objectId)) return `${at}.owner.objectId`;
    if (owner?.kind === "household" && !homes.has(owner.householdId))
      return `${at}.owner.householdId`;
  }
  for (const [index, { members }] of households.entries())
    for (const [nth, member] of members.entries())
      if (!has.thing(member)) return `households[${index}].members[${nth}]`;
  const unknown = open.findIndex((space) => !has.space(space));
  return unknown < 0 ? undefined : `open[${unknown}]`;
}

/** The plain reason a command refused for whose a thing is records; undefined for any other refusal. */
export function describeOwnershipRefusal(
  policy: OwnershipPolicy | undefined,
  payload: unknown,
  refusal: Readonly<{ path: string; check?: string }>,
  state: OwnedWorld,
  asker: Readonly<{ effectiveActorId?: string | undefined; personaId?: string | undefined }>,
): string | undefined {
  if (refusal.check === "ownership.owner@1")
    return refusal.path === "payload.to"
      ? "You have said yes to as many as you may."
      : "Only whoever owns a thing says who else may do as they like with it.";
  if (refusal.check !== "ownership.consent@1") return undefined;
  const named = (payload as Readonly<Record<string, unknown>>)[refusal.path.slice(8)];
  const { owner } = (typeof named === "string" && ownerOf(state, policy, named)) || {};
  const askers = [
    { kind: "character", objectId: asker.effectiveActorId as ObjectId },
    { kind: "persona", personaId: asker.personaId as WorldPersonaId },
  ] as const;
  // One of many things, or something inside it, is another's.
  if (!owner || askers.some((who) => owns(state, policy, owner, who)))
    return "Something of it belongs to another, who has not said you may.";
  return `${named} belongs to ${owner.kind === "persona" ? "a visitor" : ownerId(owner)}, who has not said you may.`;
}

/** Whether `who` has the say over a thing: it is theirs, or whoever it belongs to said yes to them. */
export function hasSay(
  state: OwnedWorld,
  policy: OwnershipPolicy | undefined,
  thingId: string,
  who: Holder,
): boolean {
  const found = ownerOf(state, policy, thingId);
  return (
    found !== undefined &&
    found.owner !== null &&
    (owns(state, policy, found.owner, who) || isAllowed(found, who))
  );
}

/** The thing itself and all inside it, however deep. */
export function withInside(
  { entities }: Pick<OwnedWorld, "entities">,
  thingId: string,
): readonly string[] {
  const along = new Set([thingId]);
  for (const id of along) for (const inside of entitiesInside(entities, id)) along.add(inside);
  return [...along];
}

/**
 * The recipient acquires the thing even when nobody claimed it first. Contents inherit
 * its new title unless separately owned. Only the giver's own separate titles travel.
 */
export function passedAlong(
  state: OwnedWorld,
  policy: OwnershipPolicy | undefined,
  objectId: ObjectId,
  from: Holder,
  to: Holder,
  by: "gift" | "trade",
): readonly OwnershipPass[] {
  // A resident picking something up can be recorded as a give to self.
  if (sameOwner(from, to)) return [];
  return withInside(state, objectId).flatMap((id) => {
    const found = ownerOf(state, policy, id);
    const root = id === objectId;
    const free = root && !found?.owner && found?.by !== "pack";
    const own =
      found?.owner &&
      (root || (found.on === id && found.by !== "kept")) &&
      found.owner.kind !== "side" &&
      owns(state, policy, found.owner, from) &&
      !sameOwner(found.owner, to);
    return free || own ? [passTo(state, policy, id as ObjectId, to, by)] : [];
  });
}
