import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";

export interface CommonsPolicy {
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
    readonly inputs: readonly {
      readonly material: string;
      readonly quantity: number;
    }[];
  }[];
  readonly settings: readonly {
    readonly id: string;
    readonly name: string;
    readonly spaceId: string;
    readonly dayLengthMs: number;
    readonly options: readonly {
      readonly id: string;
      readonly label: string;
      readonly opensAtMs: number;
      readonly closesAtMs: number;
    }[];
    readonly initial: string;
    readonly closedReason: string;
  }[];
  readonly quorum: number;
}

export interface CommonsMaterialQuantity {
  readonly material: string;
  readonly quantity: number;
}

export interface CommonsOwner {
  readonly spaceId: string;
  readonly personaIds: readonly string[];
}

export interface CommonsRoom {
  readonly spaceId: string;
  readonly fromSpaceId: string;
  readonly exit: string;
  readonly returnExit: string;
  readonly name: string;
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
  readonly description: string;
  readonly consumed: readonly CommonsMaterialQuantity[];
}

export interface CommonsProposal {
  readonly proposalId: string;
  readonly settingId: string;
  readonly optionId: string;
  readonly proposerId: string;
  readonly yes: readonly string[];
  readonly no: readonly string[];
}

export interface CommonsState {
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
}

export type CommonsFact =
  | Readonly<{ action: "claim"; personaId: string; spaceId: string }>
  | Readonly<{
      action: "build";
      personaId: string;
      spaceId: string;
      fromSpaceId: string;
      exit: string;
      returnExit: string;
      name: string;
      description: string;
    }>
  | Readonly<{
      action: "describe";
      personaId: string;
      spaceId: string;
      name: string;
      description: string;
    }>
  | Readonly<{
      action: "share";
      personaId: string;
      spaceId: string;
      sharedWith: string;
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
      description: string;
    }>
  | Readonly<{
      action: "propose";
      personaId: string;
      proposalId: string;
      settingId: string;
      optionId: string;
    }>
  | Readonly<{
      action: "vote";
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
const commonsSchema = z
  .strictObject({
    owners: sortedBy(
      z.strictObject({
        spaceId: id,
        personaIds: idList(1, COMMONS_MAX_OWNERS),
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
        proposerId: id,
        yes: ids,
        no: ids,
      }),
      (value) => value.proposalId,
    ),
    made: count,
    proposed: count,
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

function next(commons: CommonsState, fact: CommonsFact): CommonsState {
  switch (fact.action) {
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
          { ...current, name: fact.name, description: fact.description },
          (entry) => entry.spaceId,
        ),
      };
    }
    case "share": {
      const owner =
        commons.owners.find((entry) => entry.spaceId === fact.spaceId) ??
        refuse("spaceId", "unowned space");
      if (owner.personaIds.includes(fact.sharedWith)) refuse("sharedWith", "already an owner");
      return {
        ...commons,
        owners: upsert(
          commons.owners,
          {
            spaceId: owner.spaceId,
            personaIds: sortedUnion(owner.personaIds, fact.sharedWith),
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
          { ...current, name: fact.name, description: fact.description },
          (entry) => entry.objectId,
        ),
      };
    }
    case "propose": {
      if (fact.proposalId !== `proposal-${commons.proposed + 1}`)
        refuse("proposalId", "not the next proposal id");
      const raised: CommonsProposal = {
        proposalId: fact.proposalId,
        settingId: fact.settingId,
        optionId: fact.optionId,
        proposerId: fact.personaId,
        yes: [fact.personaId],
        no: [],
      };
      return {
        ...commons,
        proposed: commons.proposed + 1,
        proposals: upsert(commons.proposals, raised, (entry) => entry.proposalId),
      };
    }
    case "vote": {
      const current =
        commons.proposals.find((entry) => entry.proposalId === fact.proposalId) ??
        refuse("proposalId", "unknown proposal");
      if (current.settingId !== fact.settingId || current.optionId !== fact.optionId)
        refuse("settingId", "does not match the proposal");
      if (current.yes.includes(fact.personaId) || current.no.includes(fact.personaId))
        refuse("personaId", "already voted");
      if (fact.choice !== "yes" && fact.choice !== "no") refuse("choice", "not yes or no");
      if (fact.outcome !== "open" && fact.outcome !== "passed" && fact.outcome !== "failed")
        refuse("outcome", "not open, passed or failed");
      if (fact.outcome === "open") {
        const voted = {
          ...current,
          [fact.choice]: sortedUnion(current[fact.choice], fact.personaId),
        };
        return {
          ...commons,
          proposals: upsert(commons.proposals, voted, (entry) => entry.proposalId),
        };
      }
      const proposals = commons.proposals.filter((entry) => entry !== current);
      if (fact.outcome === "failed") return { ...commons, proposals };
      return {
        ...commons,
        proposals,
        settings: upsert(
          commons.settings,
          { settingId: fact.settingId, optionId: fact.optionId },
          (entry) => entry.settingId,
        ),
      };
    }
    default:
      return refuse("action", "unknown commons fact");
  }
}

/**
 * Apply one commons fact to the state, returning a new frozen state in canonical order.
 * Throws `DomainValidationError` when the fact cannot apply; the input is never changed.
 */
export function applyCommonsFact(
  commons: CommonsState | undefined,
  fact: CommonsFact,
): CommonsState {
  const result = next(commons ?? createEmptyCommons(), fact);
  // A well-formed fact keeps the state valid; a malformed one (empty id, unsorted list) is refused here.
  validateCommonsState(result, "commons");
  return deepFreeze(structuredClone(result));
}
