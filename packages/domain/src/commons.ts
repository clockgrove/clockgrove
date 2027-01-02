// package-export: *

import { decodeOpaqueId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import {
  type ClaimRule,
  type ClaimTerm,
  claimOn,
  endedClaims,
  tendedClaims,
  withClaims,
} from "./claims.js";
import { allowanceFor, recordLimitUse } from "./limits.js";
import type { WorldState } from "./world.js";

/** The acts a pack may count as tending a claimed space or a built room, by any of its owners. */
export const COMMONS_TENDING = ["access", "build", "describe", "keep", "make", "share"] as const;
export type CommonsTending = (typeof COMMONS_TENDING)[number];
export type CommonsStanding = "stays" | "clears";

export interface CommonsTerms {
  readonly action: "claim" | "build" | "vote";
  readonly when?: { readonly settingId: string; readonly optionId: string };
  readonly days?: number;
  readonly signedIn?: boolean;
  readonly withinMs?: number;
  readonly acts?: { readonly names: readonly string[]; readonly count: number };
  readonly maxRooms?: number;
}

export type StakeKind = "goods" | "work" | "room" | "resident" | "household";
export interface OptionEffect {
  readonly kind: StakeKind;
  readonly target: string;
  readonly amount: number;
  readonly reason: string;
}
export interface CommonsVoter {
  readonly residentId: string;
  readonly work: readonly string[];
  readonly weights: Readonly<Partial<Record<StakeKind, number>>>;
  readonly proposeAt?: number;
}
export interface CommonsPolicy {
  readonly voters?: readonly CommonsVoter[];
  readonly postingId?: string;
  readonly builderRoles: readonly string[];
  readonly residentRoles: readonly string[];
  readonly claimable: readonly string[];
  readonly lots: readonly string[];
  readonly materials: readonly {
    readonly id: string;
    readonly name: string;
    readonly quantity: number;
  }[];
  readonly recipes: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly limit?: { readonly units: number; readonly durationMs: number };
    readonly inputs: readonly {
      readonly material: string;
      readonly quantity: number;
    }[];
  }[];
  readonly settings: readonly ({
    readonly id: string;
    readonly name: string;
    readonly initial: string;
  } & (
    | {
        readonly kind: "choice";
        readonly options: readonly {
          readonly id: string;
          readonly label: string;
          readonly effects?: readonly OptionEffect[];
        }[];
      }
    | {
        readonly kind: "hours";
        readonly spaceId: string;
        readonly dayLengthMs: number;
        readonly closedReason: string;
        readonly options: readonly {
          readonly id: string;
          readonly label: string;
          readonly effects?: readonly OptionEffect[];
          readonly opensAtMs: number;
          readonly closesAtMs: number;
        }[];
      }
  ))[];
  readonly quorum: number | { readonly share: number; readonly outOf: number };
  readonly terms?: readonly CommonsTerms[];
  readonly votingMs?: number;
  readonly cooldownMs?: number;
  /** What becomes of a built room when its claim ends, and when an untended claim lapses. */
  readonly claims?: ClaimRule<CommonsStanding, CommonsTending>;
}

export function recipeAllowance(
  recipe: CommonsPolicy["recipes"][number],
  state: WorldState,
  personaId: string,
) {
  if (!recipe.limit) return;
  const { remaining, renewsAt } = allowanceFor(
    state,
    { personaId },
    { rule: recipe.limit, scope: `recipe:${recipe.id}` },
  );
  return { remaining, renewsAt };
}

/** Public readings in pack order, including choices that have never been put to a vote. */
export function commonsSettings(
  policy: CommonsPolicy | undefined,
  state: CommonsState | undefined,
) {
  if (!policy?.settings.length) return [];
  const selected = new Map(state?.settings.map(({ settingId, optionId }) => [settingId, optionId]));
  return policy.settings.map(({ id, name, options, initial }) => {
    const optionId = selected.get(id) ?? initial;
    const label = options.find((option) => option.id === optionId)?.label ?? optionId;
    return { settingId: id, name, optionId, label };
  });
}

export interface CommonsMaterialQuantity {
  readonly material: string;
  readonly quantity: number;
}

export interface CommonsOwner {
  readonly spaceId: string;
  readonly personaIds: readonly string[];
  readonly excluded?: readonly string[];
}

export interface CommonsRoom {
  readonly spaceId: string;
  readonly fromSpaceId: string;
  readonly exit: string;
  readonly returnExit: string;
  readonly name: string;
  readonly descriptionBy?: string;
  readonly description: string;
  readonly entry: "open" | "invited";
  readonly admitted: readonly string[];
}

export interface CommonsObject {
  readonly objectId: string;
  readonly recipeId: string;
  readonly makerId: string;
  readonly spaceId: string;
  readonly name: string;
  readonly descriptionBy?: string;
  readonly description: string;
  readonly consumed: readonly CommonsMaterialQuantity[];
}

interface Ballot {
  readonly electorate: readonly string[];
  readonly needed: number;
  readonly closesAt: string;
  readonly cooldownMs: number;
}

export interface CommonsProposal extends Ballot {
  readonly openedAt?: string;
  readonly witnesses?: readonly string[];
  readonly messages?: readonly {
    readonly weight: number;
    readonly residentId: string;
    readonly personaId: string;
    readonly optionId: string;
  }[];
  readonly proposalId: string;
  readonly settingId: string;
  readonly optionId: string;
  readonly proposerId: string;
  readonly yes: readonly string[];
  readonly no: readonly string[];
}

export interface CommonsState {
  readonly answers?: readonly {
    readonly personaId: string;
    readonly settingId: string;
    readonly proposalId: string;
    readonly answer: string;
  }[];
  readonly decided?: readonly { readonly settingId: string; readonly until: string }[];
  readonly owners: readonly CommonsOwner[];
  readonly rooms: readonly CommonsRoom[];
  readonly consumed: readonly CommonsMaterialQuantity[];
  readonly objects: readonly CommonsObject[];
  readonly settings: readonly {
    readonly settingId: string;
    readonly optionId: string;
  }[];
  readonly proposals: readonly CommonsProposal[];
  readonly made: number;
  readonly proposed: number;
  readonly cooldowns?: readonly { readonly settingId: string; readonly until: string }[];
  /** Lots a room has cleared from, where someone may stand who never came in by the next room. */
  readonly cleared?: readonly string[];
}

export type CommonsFact = CommonsAct &
  /** Present when the act claims a space or counts as tending one under the pack's lapse rule. */
  Readonly<{ term?: ClaimTerm }>;
type CommonsAct =
  | Readonly<{ action: "claim"; personaId: string; spaceId: string }>
  | Readonly<{ action: "keep"; personaId: string; spaceId: string }>
  /** `standing` is what became of a built room when its last owner left: `stays` for any other. */
  | Readonly<{
      action: "release";
      personaId: string;
      spaceId: string;
      standing: CommonsStanding;
    }>
  | Readonly<{
      action: "build";
      personaId: string;
      spaceId: string;
      fromSpaceId: string;
      exit: string;
      returnExit: string;
      name: string;
      descriptionBy?: string;
      description: string;
      /** Whether building also tends `fromSpaceId`. */
      tends?: true;
    }>
  | Readonly<{
      action: "describe";
      personaId: string;
      spaceId: string;
      name: string;
      descriptionBy?: string;
      description: string;
    }>
  | Readonly<{
      action: "share";
      personaId: string;
      spaceId: string;
      sharedWith: string;
    }>
  | Readonly<{
      action: "exclude";
      entrySpaceId: string;
      personaId: string;
      spaceId: string;
      targetId: string;
    }>
  | Readonly<{
      action: "unexclude";
      personaId: string;
      spaceId: string;
      targetId: string;
    }>
  | Readonly<{
      action: "access";
      personaId: string;
      spaceId: string;
      entry: "open" | "invited";
      admitted: readonly string[];
    }>
  | Readonly<{
      action: "make";
      personaId: string;
      objectId: string;
      recipeId: string;
      renewsAt?: string;
      spaceId: string;
      name: string;
      description: string;
      consumed: readonly CommonsMaterialQuantity[];
    }>
  | Readonly<{
      action: "name";
      personaId: string;
      objectId: string;
      name: string;
      descriptionBy?: string;
      description: string;
    }>
  | Readonly<
      Ballot & {
        action: "propose";
        answer?: string;
        witnesses?: readonly string[];
        at: string;
        personaId: string;
        proposalId: string;
        settingId: string;
        optionId: string;
      }
    >
  | Readonly<{
      action: "tell-vote";
      weight: number;
      personaId: string;
      residentId: string;
      proposalId: string;
      optionId: string;
    }>
  | Readonly<{
      action: "vote";
      answer?: string;
      at: string;
      personaId: string;
      proposalId: string;
      choice: "yes" | "no";
      outcome: "open" | "passed" | "failed";
      settingId: string;
      optionId: string;
    }>;

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function ascending(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || compare(values[index - 1]!, value) < 0);
}

/** Most owners one space may have; `share` past it is refused, so stored state stays bounded. */
export const COMMONS_MAX_OWNERS = 8;
/** Most personas one built room may admit by invitation. */
export const COMMONS_MAX_ADMITTED = 32;

const id = z.string().min(1);
const text = z.string();
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
function idList(min: number, max = Number.MAX_SAFE_INTEGER) {
  return z.array(id).min(min).max(max).refine(ascending, "must be sorted and distinct");
}
const ids = idList(0);
function sortedBy<T extends z.ZodTypeAny>(entry: T, key: (value: z.infer<T>) => string) {
  return z
    .array(entry)
    .refine((values) => ascending(values.map(key)), "must be sorted and distinct");
}
const quantities = sortedBy(
  z.strictObject({ material: id, quantity: count.min(1) }),
  (value) => value.material,
);
const inputs = quantities.refine((values) => values.length > 0, "must not be empty");
const time = z.string().regex(/^(0|[1-9][0-9]*)$/u);
const ballot = z.object({
  electorate: idList(1),
  needed: count.min(1),
  closesAt: time,
  cooldownMs: count,
});
const pairKey = (entry: { personaId: string }, other: string) =>
  JSON.stringify([entry.personaId, other]);
const commonsSchema = z
  .strictObject({
    owners: sortedBy(
      z.strictObject({
        spaceId: id,
        personaIds: idList(1, COMMONS_MAX_OWNERS),
        excluded: idList(1).optional(),
      }),
      (value) => value.spaceId,
    ),
    rooms: sortedBy(
      z.strictObject({
        spaceId: id,
        fromSpaceId: id,
        exit: id,
        returnExit: id,
        name: text,
        description: text,
        descriptionBy: id.optional(),
        entry: z.enum(["open", "invited"]),
        admitted: idList(0, COMMONS_MAX_ADMITTED),
      }),
      (value) => value.spaceId,
    ),
    consumed: quantities,
    objects: sortedBy(
      z.strictObject({
        objectId: id,
        recipeId: id,
        makerId: id,
        spaceId: id,
        name: text,
        description: text,
        descriptionBy: id.optional(),
        consumed: inputs,
      }),
      (value) => value.objectId,
    ),
    settings: sortedBy(z.strictObject({ settingId: id, optionId: id }), (value) => value.settingId),
    proposals: sortedBy(
      z.strictObject({
        proposalId: id,
        settingId: id,
        optionId: id,
        ...ballot.shape,
        proposerId: id,
        openedAt: time.optional(),
        witnesses: ids.optional(),
        messages: sortedBy(
          z.strictObject({ weight: count, residentId: id, personaId: id, optionId: id }),
          (m) => pairKey(m, m.residentId),
        ).optional(),
        yes: ids,
        no: ids,
      }),
      (value) => value.proposalId,
    ),
    answers: sortedBy(
      z.strictObject({ personaId: id, settingId: id, proposalId: id, answer: id }),
      (a) => pairKey(a, a.settingId),
    ).optional(),
    decided: sortedBy(
      z.strictObject({ settingId: id, until: time }),
      (d) => d.settingId,
    ).optional(),
    made: count,
    proposed: count,
    cooldowns: sortedBy(
      z.strictObject({ settingId: id, until: time }),
      (entry) => entry.settingId,
    ).optional(),
    cleared: idList(1).optional(),
  })
  .refine(
    // The aggregate is exactly what the made objects consumed, so it cannot hide spent material.
    (state) =>
      JSON.stringify(state.consumed) ===
      JSON.stringify(
        addQuantities(
          [],
          state.objects.flatMap((entry) => entry.consumed),
        ),
      ),
    {
      message: "must equal the sum of the objects' inputs",
      path: ["consumed"],
    },
  );

export function validateCommonsState(value: unknown, path: string): asserts value is CommonsState {
  const parsed = commonsSchema.safeParse(value);
  if (!parsed.success) {
    const at = parsed.error.issues[0]?.path.map(String).join(".");
    throw new DomainValidationError(at ? `${path}.${at}` : path, "invalid commons state");
  }
}

/** Only declared initial choices can exist before the first commons act. */
export function isInitialCommons(state: CommonsState): boolean {
  return (
    state.settings.length > 0 &&
    !state.owners.length &&
    !state.rooms.length &&
    !state.cleared?.length &&
    !state.consumed.length &&
    !state.objects.length &&
    !state.proposals.length &&
    !state.cooldowns?.length &&
    !state.answers?.length &&
    !state.decided?.length &&
    state.made === 0 &&
    state.proposed === 0
  );
}

export function createEmptyCommons(): CommonsState {
  return deepFreeze({
    owners: [],
    rooms: [],
    consumed: [],
    objects: [],
    settings: [],
    proposals: [],
    made: 0,
    proposed: 0,
  });
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function refuse(field: string, message: string): never {
  throw new DomainValidationError(`fact.${field}`, message);
}

function upsert<T>(values: readonly T[], entry: T, key: (value: T) => string): T[] {
  return [...values.filter((value) => key(value) !== key(entry)), entry].sort((left, right) =>
    compare(key(left), key(right)),
  );
}

function sortedUnion(values: readonly string[], added: string): string[] {
  return [...new Set([...values, added])].sort(compare);
}

function addQuantities(
  totals: readonly CommonsMaterialQuantity[],
  added: readonly CommonsMaterialQuantity[],
): CommonsMaterialQuantity[] {
  const sums = new Map(totals.map((entry) => [entry.material, entry.quantity]));
  for (const entry of added)
    sums.set(entry.material, (sums.get(entry.material) ?? 0) + entry.quantity);
  return [...sums.entries()]
    .map(([material, quantity]) => ({ material, quantity }))
    .sort((left, right) => compare(left.material, right.material));
}

function room(commons: CommonsState, spaceId: string): CommonsRoom {
  return (
    commons.rooms.find((entry) => entry.spaceId === spaceId) ?? refuse("spaceId", "unknown room")
  );
}

function object(commons: CommonsState, objectId: string): CommonsObject {
  return (
    commons.objects.find((entry) => entry.objectId === objectId) ??
    refuse("objectId", "unknown object")
  );
}

/**
 * What becomes of a space when its claim ends under `standing`: a built room `clears` only when no
 * other room is entered through it and nothing physical (`occupied`) lies in it; else it `stays`.
 */
export function commonsStanding(
  commons: CommonsState,
  spaceId: string,
  standing: CommonsStanding,
  occupied: () => boolean,
): CommonsStanding {
  return standing === "clears" &&
    commons.rooms.some((entry) => entry.spaceId === spaceId) &&
    !commons.rooms.some((entry) => entry.fromSpaceId === spaceId) &&
    !occupied()
    ? "clears"
    : "stays";
}

/**
 * Each built room has just one entrance. A boundary between different holders
 * therefore needs passage through every ancestor. Mark each ancestor at most
 * once, including when the last holder leaves a room standing.
 */
function keepPassage(commons: CommonsState): CommonsState {
  if (!commons.owners.some((owner) => owner.excluded)) return commons;
  const holders = new Map(commons.owners.map((owner) => [owner.spaceId, owner.personaIds]));
  const parent = new Map(commons.rooms.map((room) => [room.spaceId, room.fromSpaceId]));
  const needed = new Set<string>();
  for (const [id, from] of parent) {
    const above = holders.get(from);
    const below = holders.get(id);
    if (above && below?.length === above.length && above.every((who, i) => who === below[i]))
      continue;
    let through: string | undefined = from;
    while (through !== undefined && !needed.has(through)) {
      needed.add(through);
      through = parent.get(through);
    }
  }
  return {
    ...commons,
    owners: commons.owners.map((owner) =>
      owner.excluded && needed.has(owner.spaceId)
        ? { spaceId: owner.spaceId, personaIds: owner.personaIds }
        : owner,
    ),
  };
}

/**
 * The commons after a space's claim ends: nobody owns it. A room that clears leaves its lot unbuilt
 * and the things made in it where it was entered from; one that stays is open to whoever comes.
 */
export function endCommonsClaim(
  commons: CommonsState,
  spaceId: string,
  standing: CommonsStanding,
): CommonsState {
  const owners = commons.owners.filter((entry) => entry.spaceId !== spaceId);
  if (owners.length === commons.owners.length) refuse("spaceId", "unowned space");
  const built = commons.rooms.find((entry) => entry.spaceId === spaceId);
  if (standing !== commonsStanding(commons, spaceId, standing, () => false))
    refuse("standing", "this space cannot clear");
  if (built === undefined) return { ...commons, owners };
  if (standing === "stays")
    return keepPassage({
      ...commons,
      owners,
      rooms: upsert(
        commons.rooms,
        { ...built, entry: "open", admitted: [] },
        (entry) => entry.spaceId,
      ),
    });
  return {
    ...commons,
    owners,
    rooms: commons.rooms.filter((entry) => entry !== built),
    cleared: sortedUnion(commons.cleared ?? [], spaceId),
    objects: commons.objects.map((entry) =>
      entry.spaceId === spaceId ? { ...entry, spaceId: built.fromSpaceId } : entry,
    ),
  };
}

function next(commons: CommonsState, fact: CommonsFact): CommonsState {
  switch (fact.action) {
    case "keep":
    case "release": {
      const owner =
        commons.owners.find((entry) => entry.spaceId === fact.spaceId) ??
        refuse("spaceId", "unowned space");
      if (!owner.personaIds.includes(fact.personaId)) refuse("personaId", "not an owner");
      if (fact.action === "keep") return commons;
      if (owner.personaIds.length === 1)
        return endCommonsClaim(commons, fact.spaceId, fact.standing);
      if (fact.standing !== "stays") refuse("standing", "others still own this space");
      return keepPassage({
        ...commons,
        owners: upsert(
          commons.owners,
          { ...owner, personaIds: owner.personaIds.filter((entry) => entry !== fact.personaId) },
          (entry) => entry.spaceId,
        ),
      });
    }
    case "claim":
      if (commons.owners.some((entry) => entry.spaceId === fact.spaceId))
        refuse("spaceId", "already owned");
      return {
        ...commons,
        owners: upsert(
          commons.owners,
          { spaceId: fact.spaceId, personaIds: [fact.personaId] },
          (entry) => entry.spaceId,
        ),
      };
    case "build": {
      if (commons.rooms.some((entry) => entry.spaceId === fact.spaceId))
        refuse("spaceId", "room already built");
      if (commons.owners.some((entry) => entry.spaceId === fact.spaceId))
        refuse("spaceId", "already owned");
      const built: CommonsRoom = {
        spaceId: fact.spaceId,
        fromSpaceId: fact.fromSpaceId,
        exit: fact.exit,
        returnExit: fact.returnExit,
        name: fact.name,
        description: fact.description,
        ...(fact.descriptionBy && { descriptionBy: fact.descriptionBy }),
        entry: "open",
        admitted: [],
      };
      return {
        ...commons,
        rooms: upsert(commons.rooms, built, (entry) => entry.spaceId),
        owners: upsert(
          commons.owners,
          { spaceId: fact.spaceId, personaIds: [fact.personaId] },
          (entry) => entry.spaceId,
        ),
      };
    }
    case "describe": {
      const current = room(commons, fact.spaceId);
      return {
        ...commons,
        rooms: upsert(
          commons.rooms,
          {
            ...current,
            name: fact.name,
            description: fact.description,
            ...(fact.descriptionBy && { descriptionBy: fact.descriptionBy }),
          },
          (entry) => entry.spaceId,
        ),
      };
    }
    case "exclude":
    case "unexclude":
    case "share": {
      const owner =
        commons.owners.find((entry) => entry.spaceId === fact.spaceId) ??
        refuse("spaceId", "unowned space");
      const target = fact.action === "share" ? fact.sharedWith : fact.targetId;
      if (owner.personaIds.includes(target)) refuse("target", "already an owner");
      const excluded =
        fact.action === "exclude"
          ? sortedUnion(owner.excluded ?? [], target)
          : owner.excluded?.filter((id) => id !== target);
      return {
        ...commons,
        owners: upsert(
          commons.owners,
          {
            spaceId: owner.spaceId,
            personaIds:
              fact.action === "share" ? sortedUnion(owner.personaIds, target) : owner.personaIds,
            ...(excluded?.length && { excluded }),
          },
          (entry) => entry.spaceId,
        ),
      };
    }
    case "access": {
      const current = room(commons, fact.spaceId);
      return {
        ...commons,
        rooms: upsert(
          commons.rooms,
          { ...current, entry: fact.entry, admitted: [...fact.admitted] },
          (entry) => entry.spaceId,
        ),
      };
    }
    case "make": {
      if (fact.objectId !== `made-${commons.made + 1}`)
        refuse("objectId", "not the next object id");
      if (commons.objects.some((entry) => entry.objectId === fact.objectId))
        refuse("objectId", "object already made");
      const made: CommonsObject = {
        objectId: fact.objectId,
        recipeId: fact.recipeId,
        makerId: fact.personaId,
        spaceId: fact.spaceId,
        name: fact.name,
        description: fact.description,
        consumed: fact.consumed.map((entry) => ({ ...entry })),
      };
      return {
        ...commons,
        made: commons.made + 1,
        objects: upsert(commons.objects, made, (entry) => entry.objectId),
        consumed: addQuantities(commons.consumed, fact.consumed),
      };
    }
    case "name": {
      const current = object(commons, fact.objectId);
      return {
        ...commons,
        objects: upsert(
          commons.objects,
          {
            ...current,
            name: fact.name,
            description: fact.description,
            ...(fact.descriptionBy && { descriptionBy: fact.descriptionBy }),
          },
          (entry) => entry.objectId,
        ),
      };
    }
    case "tell-vote": {
      const proposal =
        commons.proposals.find((p) => p.proposalId === fact.proposalId) ??
        refuse("proposalId", "unknown proposal");
      if (!proposal.electorate.includes(residentPersona(fact.residentId)))
        refuse("residentId", "not a voter");
      const { residentId, personaId, optionId, weight } = fact;
      const messages = upsert(
        proposal.messages ?? [],
        { residentId, personaId, optionId, weight },
        (m) => pairKey(m, m.residentId),
      );
      return {
        ...commons,
        proposals: upsert(commons.proposals, { ...proposal, messages }, (p) => p.proposalId),
      };
    }
    case "propose": {
      if (fact.proposalId !== `proposal-${commons.proposed + 1}`)
        refuse("proposalId", "not the next proposal id");
      if (
        !ballot.safeParse(fact).success ||
        !fact.electorate.includes(fact.personaId) ||
        !time.safeParse(fact.at).success ||
        BigInt(fact.at) >= BigInt(fact.closesAt) ||
        commons.proposals.some((p) => p.settingId === fact.settingId)
      )
        refuse("proposalId", "invalid opening ballot");
      const raised: CommonsProposal = {
        proposalId: fact.proposalId,
        settingId: fact.settingId,
        optionId: fact.optionId,
        proposerId: fact.personaId,
        ...(fact.witnesses && { witnesses: fact.witnesses, openedAt: fact.at }),
        yes: [fact.personaId],
        no: [],
        electorate: fact.electorate,
        needed: fact.needed,
        closesAt: fact.closesAt,
        cooldownMs: fact.cooldownMs,
      };
      return settle(
        { ...rememberVote(commons, fact), proposed: commons.proposed + 1 },
        raised,
        BigInt(fact.at),
      );
    }
    case "vote": {
      const current =
        commons.proposals.find((entry) => entry.proposalId === fact.proposalId) ??
        refuse("proposalId", "unknown proposal");
      if (current.settingId !== fact.settingId || current.optionId !== fact.optionId)
        refuse("settingId", "does not match the proposal");
      if (
        !current.electorate.includes(fact.personaId) ||
        current.yes.includes(fact.personaId) ||
        current.no.includes(fact.personaId)
      )
        refuse("personaId", "ineligible or already voted");
      if (fact.choice !== "yes" && fact.choice !== "no") refuse("choice", "not yes or no");
      if (!time.safeParse(fact.at).success || BigInt(fact.at) >= BigInt(current.closesAt))
        refuse("at", "invalid vote time");
      const voted = {
        ...current,
        [fact.choice]: sortedUnion(current[fact.choice], fact.personaId),
      };
      if (fact.outcome !== commonsOutcome(voted, voted.yes.length, voted.no.length))
        refuse("outcome", "incorrect vote outcome");
      return settle(rememberVote(commons, fact), voted, BigInt(fact.at));
    }
    default:
      return refuse("action", "unknown commons fact");
  }
}

export function residentPersona(id: string) {
  return `resident:${id}`;
}

function rememberVote(
  commons: CommonsState,
  fact: Extract<CommonsFact, { action: "vote" | "propose" }>,
): CommonsState {
  const { answer, personaId, settingId, proposalId } = fact;
  if (answer === undefined) return commons;
  return {
    ...commons,
    answers: upsert(commons.answers ?? [], { answer, personaId, settingId, proposalId }, (a) =>
      pairKey(a, a.settingId),
    ),
  };
}

/** Before the deadline even unanimous remaining votes must leave the result unchanged. */
export function commonsOutcome(proposal: Ballot, yes: number, no: number, closed = false) {
  const left = closed ? 0 : proposal.electorate.length - yes - no;
  if (yes >= proposal.needed && yes > no + left) return "passed";
  if (yes + left < proposal.needed || yes + left <= no) return "failed";
  return "open";
}

function settle(commons: CommonsState, proposal: CommonsProposal, at: bigint): CommonsState {
  const { settingId, optionId, yes, no, cooldownMs } = proposal;
  const outcome = commonsOutcome(proposal, yes.length, no.length, at >= BigInt(proposal.closesAt));
  if (outcome === "open")
    return { ...commons, proposals: upsert(commons.proposals, proposal, (p) => p.proposalId) };
  return {
    ...commons,
    proposals: commons.proposals.filter((p) => p.proposalId !== proposal.proposalId),
    ...(proposal.openedAt !== undefined && {
      decided: upsert(
        commons.decided ?? [],
        {
          settingId,
          until: String(
            at +
              (cooldownMs
                ? BigInt(cooldownMs)
                : BigInt(proposal.closesAt) - BigInt(proposal.openedAt)),
          ),
        },
        (d) => d.settingId,
      ),
    }),
    ...(outcome === "passed" && {
      settings: upsert(commons.settings, { settingId, optionId }, (s) => s.settingId),
    }),
    ...(cooldownMs > 0 && {
      cooldowns: upsert(
        commons.cooldowns ?? [],
        { settingId, until: String(at + BigInt(cooldownMs)) },
        (s) => s.settingId,
      ),
    }),
  };
}

export function closeCommonsProposals(commons: CommonsState, at: bigint): CommonsState {
  let result = commons;
  for (const proposal of commons.proposals) {
    const deadline = BigInt(proposal.closesAt);
    if (deadline <= at) result = settle(result, proposal, deadline);
  }
  return result === commons ? commons : deepFreeze(result);
}

/**
 * Apply one commons fact to the state, returning a new frozen state in canonical order.
 * Throws `DomainValidationError` when the fact cannot apply; the input is never changed.
 */
export function applyCommonsFact(
  commons: CommonsState | undefined,
  fact: CommonsFact,
): CommonsState {
  const changed = next(commons ?? createEmptyCommons(), fact);
  const result =
    fact.action === "build" ||
    fact.action === "claim" ||
    fact.action === "share" ||
    fact.action === "unexclude"
      ? keepPassage(changed)
      : changed;
  // A well-formed fact keeps the state valid; a malformed one (empty id, unsorted list) is refused here.
  validateCommonsState(result, "commons");
  return deepFreeze(structuredClone(result));
}

/** Whether anything physical lies in a space, so a room on it cannot clear. */
export function spaceOccupied(state: WorldState, spaceId: string): boolean {
  return state.entities.some((entity) => entity.spaceId === spaceId);
}

/**
 * Apply one commons fact to a world at its simulation time: the commons, and the claim the fact
 * opens, tends or ends. A new room is a claim of its own, and building tends the space built from.
 */
export function applyWorldCommonsFact<S extends WorldState>(state: S, fact: CommonsFact): S {
  if (fact.action === "make" && fact.renewsAt !== undefined)
    state = recordLimitUse(
      state,
      { personaId: fact.personaId },
      { scope: `recipe:${fact.recipeId}`, renewsAt: fact.renewsAt },
      1,
    );
  const commons = applyCommonsFact(state.commons, fact);
  const next = { ...state, commons };
  // Someone who stepped fully out has no body inside to move. Their next visit
  // starts at the public entrance instead of restoring them behind the closed door.
  if (
    fact.action === "exclude" &&
    state.visitors?.some(
      (body) => body.personaId === fact.targetId && body.steppedOut?.returnTo === fact.spaceId,
    )
  ) {
    const returnTo = decodeOpaqueId(fact.entrySpaceId, "SpaceId");
    return {
      ...next,
      visitors: state.visitors.map((body) =>
        body.personaId === fact.targetId && body.steppedOut?.returnTo === fact.spaceId
          ? { ...body, steppedOut: { ...body.steppedOut, returnTo } }
          : body,
      ),
    };
  }
  if (fact.action === "release")
    return commons.owners.some((entry) => entry.spaceId === fact.spaceId)
      ? next
      : withClaims(next, endedClaims(state.claims, "space", fact.spaceId));
  if (fact.term === undefined) return next;
  if (!("spaceId" in fact)) return refuse("term", "this act tends no space");
  let claims = state.claims;
  const tend = (id: string, act: string) => {
    claims = tendedClaims(
      claims,
      { place: "space", id, tendedAt: state.simulationTime, tendedBy: fact.personaId, act },
      fact.term!,
    );
  };
  if (fact.action === "build") {
    tend(fact.spaceId, "claim");
    // The space built from was the builder's; it is tended when the pack counts building.
    if (fact.tends === true) tend(fact.fromSpaceId, "build");
  } else tend(fact.spaceId, fact.action);
  return withClaims(next, claims ?? []);
}

/** The claims under a lapse rule on spaces a persona owns, soonest to lapse first. */
export function commonsClaimsOf(state: WorldState, personaId: string) {
  return (state.commons?.owners ?? [])
    .filter((owner) => owner.personaIds.includes(personaId))
    .flatMap((owner) => claimOn(state, "space", owner.spaceId) ?? [])
    .sort((left, right) =>
      left.deadline === right.deadline
        ? compare(left.id, right.id)
        : left.deadline < right.deadline
          ? -1
          : 1,
    );
}
