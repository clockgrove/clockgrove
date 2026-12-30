import { DEED_KINDS, type DeedKind, isDeedKind } from "./deeds.js";
import {
  array,
  ContractDecodeError,
  each,
  exactKeys,
  freeze,
  literal,
  nonNegativeInteger,
  optional,
  record,
  string,
  together,
} from "./validation.js";

/** The relations of a belief that is not about a deed. */
export const BELIEF_RELATIONS = [
  "relieves-hunger",
  "relieves-thirst",
  "shelters",
  "is-at",
] as const;
export type BeliefRelation = (typeof BELIEF_RELATIONS)[number];

/** Decision: enough for a pack's cast; every rule of a character is read when its beliefs change. */
export const MAX_GUESS_RULES = 64;
/** Decision: three beliefs join two facts through a third; each premise multiplies the pairings. */
export const MAX_GUESS_PREMISES = 3;

/** An ID, or a name standing for any one ID, the same wherever the rule repeats the name. */
export type GuessTerm = string | { readonly any: string };

/** The parts of a belief a premise can speak of. */
export const GUESS_PARTS = ["subjectId", "placeId", "doerId", "thingId", "ownerId"] as const;
export type GuessPart = (typeof GUESS_PARTS)[number];

/** Something its holder must believe: a belief of this relation with these parts. */
export interface GuessPremise extends Readonly<Partial<Record<GuessPart, GuessTerm>>> {
  readonly relation: BeliefRelation | DeedKind;
}

/** What a rule concludes. `placeId` exactly with `is-at`. */
export interface GuessConclusion {
  readonly relation: BeliefRelation;
  readonly subjectId: GuessTerm;
  readonly placeId?: GuessTerm;
}

/** A rule by which characters conclude one thing from others they believe. */
export interface GuessRule {
  readonly id: string;
  /** Who reasons so; unique and sorted. */
  readonly actorIds: readonly string[];
  readonly when: readonly GuessPremise[];
  readonly conclude: GuessConclusion;
  /** How much of its least certain ground's certainty a guess keeps, in basis points, 1 to 9999. */
  readonly confidence: number;
}

/** How a guess was reached: the rule, and the revision of each belief it came from. */
export interface BeliefGuess {
  readonly source: "guessed";
  readonly ruleId: string;
  readonly from: readonly { readonly beliefId: string; readonly revision: number }[];
}

function id(value: unknown, path: string): string {
  const text = string(value, path);
  if (text === "" || text.trim() !== text) throw new ContractDecodeError(path, "expected an ID");
  return text;
}

function term(value: unknown, path: string): GuessTerm {
  if (typeof value === "string") return id(value, path);
  return together<{ readonly any: string }>((attempt) => {
    const input = record(value, path);
    exactKeys(input, ["any"], [], path, attempt);
    return freeze({ any: attempt(() => id(input.any, `${path}.any`)) });
  });
}

function premise(value: unknown, path: string): GuessPremise {
  return together<GuessPremise>((attempt) => {
    const input = record(value, path);
    const relation = literal(
      input.relation,
      [...BELIEF_RELATIONS, ...DEED_KINDS],
      `${path}.relation`,
    );
    const parts: readonly GuessPart[] = isDeedKind(relation)
      ? ["doerId", "thingId", "ownerId", "placeId"]
      : relation === "is-at"
        ? ["subjectId", "placeId"]
        : ["subjectId"];
    exactKeys(input, ["relation"], parts, path, attempt);
    const made: { relation: GuessPremise["relation"] } & Partial<Record<GuessPart, GuessTerm>> = {
      relation,
    };
    for (const part of parts) {
      const given = attempt(() => optional(input, part, term, path));
      if (given !== undefined) made[part] = given;
    }
    return freeze(made);
  });
}

function conclusion(value: unknown, path: string): GuessConclusion {
  return together<GuessConclusion>((attempt) => {
    const input = record(value, path);
    const relation = literal(input.relation, BELIEF_RELATIONS, `${path}.relation`);
    const placed = relation === "is-at";
    exactKeys(input, ["relation", "subjectId", ...(placed ? ["placeId"] : [])], [], path, attempt);
    const subjectId = attempt(() => term(input.subjectId, `${path}.subjectId`));
    const placeId = placed ? attempt(() => term(input.placeId, `${path}.placeId`)) : undefined;
    return freeze({ relation, subjectId, ...(placeId === undefined ? {} : { placeId }) });
  });
}

function bounded<T>(
  value: unknown,
  path: string,
  most: number,
  item: (value: unknown, path: string) => T,
): readonly T[] {
  // A list past its bound is not read on.
  const read = Array.isArray(value) && value.length > most ? array : each;
  const list = read(value, path, item);
  if (list.length < 1 || list.length > most)
    throw new ContractDecodeError(path, `expected 1 to ${most}`);
  return freeze(list);
}

function rule(value: unknown, path: string): GuessRule {
  return together<GuessRule>((attempt) => {
    const input = record(value, path);
    exactKeys(input, ["id", "actorIds", "when", "conclude", "confidence"], [], path, attempt);
    const actorIds = attempt(() =>
      bounded(input.actorIds, `${path}.actorIds`, Number.POSITIVE_INFINITY, id),
    );
    actorIds?.forEach((actorId, index) => {
      if (index > 0 && actorIds[index - 1]! >= actorId)
        attempt(() => {
          throw new ContractDecodeError(
            `${path}.actorIds[${index}]`,
            "expected unique IDs in sorted order",
          );
        });
    });
    const when = attempt(() => bounded(input.when, `${path}.when`, MAX_GUESS_PREMISES, premise));
    const conclude = attempt(() => conclusion(input.conclude, `${path}.conclude`));
    const bound = new Set(
      when?.flatMap((one) =>
        GUESS_PARTS.flatMap((part) => (typeof one[part] === "object" ? [one[part].any] : [])),
      ),
    );
    for (const part of ["subjectId", "placeId"] as const) {
      const term = conclude?.[part];
      if (when && typeof term === "object" && !bound.has(term.any))
        attempt(() => {
          throw new ContractDecodeError(
            `${path}.conclude.${part}.any`,
            "expected a name used in when",
          );
        });
    }
    const confidence = attempt(() => {
      const confidence = nonNegativeInteger(input.confidence, `${path}.confidence`);
      if (confidence < 1 || confidence > 9999)
        throw new ContractDecodeError(`${path}.confidence`, "expected 1 to 9999 basis points");
      return confidence;
    });
    return freeze({
      id: attempt(() => id(input.id, `${path}.id`)),
      actorIds,
      when,
      conclude,
      confidence,
    });
  });
}

/** Decodes the `guesses` of a belief policy; any breach throws `ContractDecodeError`. */
export function decodeGuessRules(value: unknown, path = "guesses"): readonly GuessRule[] {
  return together<readonly GuessRule[]>((attempt) => {
    const rules = attempt(() => bounded(value, path, MAX_GUESS_RULES, rule));
    rules?.forEach((one, index) => {
      if (index > 0 && rules[index - 1]!.id >= one.id)
        attempt(() => {
          throw new ContractDecodeError(
            `${path}[${index}].id`,
            "expected unique IDs in sorted order",
          );
        });
    });
    return rules ?? [];
  });
}

/** Decodes the `guess` member of a `BeliefRevised` payload; any breach throws. */
export function decodeBeliefGuess(value: unknown, path = "guess"): BeliefGuess {
  const input = record(value, path);
  exactKeys(input, ["source", "ruleId", "from"], [], path);
  const from = bounded(input.from, `${path}.from`, MAX_GUESS_PREMISES, (item, at) => {
    const ground = record(item, at);
    exactKeys(ground, ["beliefId", "revision"], [], at);
    const beliefId = string(ground.beliefId, `${at}.beliefId`);
    if (!/^belief:[0-9a-f]{64}$/.test(beliefId))
      throw new ContractDecodeError(`${at}.beliefId`, "expected a belief: ID");
    const revision = nonNegativeInteger(ground.revision, `${at}.revision`);
    if (revision < 1) throw new ContractDecodeError(`${at}.revision`, "expected at least 1");
    return freeze({ beliefId, revision });
  });
  if (new Set(from.map(({ beliefId }) => beliefId)).size !== from.length)
    throw new ContractDecodeError(`${path}.from`, "expected each belief once");
  return freeze({
    source: literal(input.source, ["guessed"] as const, `${path}.source`),
    ruleId: id(input.ruleId, `${path}.ruleId`),
    from,
  });
}
