import { fail } from "./errors.js";
import { array, compareText, exact, isRecord, text } from "./validation/shape.js";

export const THING_FACTS = [
  "mass",
  "size",
  "material",
  "condition",
  "heldBy",
  "restsOn",
  "bears",
  "moves",
] as const;
export const BODY_FACTS = ["hands", "reach", "strength", "senses", "height", "mends"] as const;
export const PLACE_FACTS = ["light", "weather", "ground", "grip", "passages", "footing"] as const;
/**
 * What a thing starts as and holds, and how many `people` it takes to lift; the author declares these,
 * a build never proposes them.
 */
export const THING_STATE_FACTS = [
  "wetness",
  "heat",
  "holds",
  "amount",
  "capacity",
  "people",
] as const;
/**
 * What a thing does when it is used on a character: the kind of food it is, how much hunger it takes
 * away, and whether it serves as a lead or a bandage. Declared by the author, never proposed.
 */
export const THING_TENDING_FACTS = ["food", "feeds", "serves"] as const;
/** The kinds of food a body eats, and whether it comes when led. */
export const BODY_TENDING_FACTS = ["eats", "led"] as const;
/**
 * The words on a thing, and the script they are in when not everyone can read it. Declared by the
 * author, never proposed.
 */
export const THING_WRITING_FACTS = ["writing", "script"] as const;
/** The scripts a body knows how to read. */
export const BODY_READING_FACTS = ["reads"] as const;
/** What rains, shines or stands in a place; declared by the author, never proposed. */
export const PLACE_STATE_FACTS = ["sky", "water"] as const;
export type PlainFactName =
  | (typeof THING_FACTS)[number]
  | (typeof THING_STATE_FACTS)[number]
  | (typeof THING_TENDING_FACTS)[number]
  | (typeof THING_WRITING_FACTS)[number]
  | (typeof BODY_FACTS)[number]
  | (typeof BODY_TENDING_FACTS)[number]
  | (typeof BODY_READING_FACTS)[number]
  | (typeof PLACE_FACTS)[number]
  | (typeof PLACE_STATE_FACTS)[number];
export const FACT_SIZES = ["palm", "hand", "armful", "two-person", "fixed"] as const;
export const FACT_REACHES = ["short", "ordinary", "long"] as const;
export const FACT_STRENGTHS = ["weak", "ordinary", "strong"] as const;
export const FACT_HEIGHTS = ["short", "ordinary", "tall"] as const;
export const FACT_SENSES = ["sight", "touch", "smell", "hearing"] as const;
export const FACT_LIGHTS = ["dark", "dim", "bright"] as const;
export const FACT_WETNESS = ["dry", "damp", "soaked"] as const;
export const FACT_HEATS = ["frozen", "cold", "warm", "hot", "burning", "charred"] as const;
export const FACT_POURABLES = ["water", "oil", "grain"] as const;
export const FACT_SKIES = ["covered", "clear", "sun", "rain"] as const;
export const FACT_WATERS = ["none", "shallow", "deep"] as const;
/** How well the ground holds a thing set on it against a push. */
export const FACT_GRIPS = ["slick", "loose", "firm"] as const;
/** How a thing goes with its bearer: held, or pushed on wheels like a cart. */
export const FACT_MOVES = ["carried", "rolled"] as const;
export const FACT_FOOTINGS = ["firm", "soft", "rough"] as const;
/** What a thing is for on a body: led by it, or its wound bound with it. */
export const FACT_SERVICES = ["lead", "bandage"] as const;
/** Whether a body comes on a lead. */
export const FACT_LED = ["comes", "balks"] as const;
export const FACT_STATUSES = ["proposed", "confirmed", "sealed"] as const;
/** Kinds of material, softest first; `mends` lists the kinds a body knows how to mend. */
export const MATERIAL_KINDS = [
  "loose",
  "cloth",
  "wood",
  "bone",
  "clay",
  "glass",
  "stone",
  "metal",
] as const;
export type MaterialKind = (typeof MATERIAL_KINDS)[number] | "other";

const MATERIAL_WORDS: Readonly<Record<(typeof MATERIAL_KINDS)[number], readonly string[]>> = {
  loose: ["sand", "grain", "flour", "soil", "earth", "dust", "salt", "gravel", "meal", "powder"],
  cloth: ["cloth", "linen", "wool", "cotton", "silk", "leather", "rope", "hemp", "canvas", "paper"],
  wood: ["wood", "oak", "pine", "elm", "beech", "birch", "timber", "plank", "wicker", "willow"],
  bone: ["bone", "horn", "antler", "ivory", "shell"],
  clay: ["clay", "pottery", "ceramic", "earthenware", "porcelain", "terracotta", "stoneware"],
  glass: ["glass", "crystal"],
  stone: ["stone", "rock", "granite", "marble", "slate", "flint", "brick"],
  metal: ["metal", "iron", "steel", "bronze", "copper", "brass", "tin", "lead", "silver", "gold"],
};

/** The hardest kind a `material` phrase names by its words, or `other` when it names none. */
export function materialKind(material: string): MaterialKind {
  const words = material.toLowerCase().split(/[^a-z]+/u);
  for (let index = MATERIAL_KINDS.length - 1; index >= 0; index -= 1) {
    const kind = MATERIAL_KINDS[index]!;
    if (MATERIAL_WORDS[kind].some((word) => words.includes(word))) return kind;
  }
  return "other";
}
export type PlainFactValue = number | string | readonly string[];

export interface PlainFactRecord {
  readonly subject: string;
  readonly fact: PlainFactName;
  readonly status: (typeof FACT_STATUSES)[number];
  /** Absent only on a proposal the model gave no usable answer for: asked, never asked again, never told. */
  readonly value?: PlainFactValue;
  readonly secret?: true;
}

/** The body of every visitor. A character's body is recorded under its kind: its archetype id. */
export const VISITOR_BODY = "visitor";

/** Asks a model for the missing plain facts of one thing or place, from its description. */
export interface FactProposalPort {
  propose(request: {
    readonly subject: string;
    readonly kind: "thing" | "place";
    readonly name: string;
    readonly description: string;
    /** The missing fact names, in vocabulary order. */
    readonly facts: readonly PlainFactName[];
  }): Promise<
    | { readonly kind: "proposed"; readonly values: Readonly<Record<string, unknown>> }
    | { readonly kind: "failed"; readonly code: string }
  >;
  /** How many calls one build may make: a nonnegative safe integer. */
  readonly budget: number;
}

const has = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

const ofThing = [
  ...THING_FACTS,
  ...THING_STATE_FACTS,
  ...THING_TENDING_FACTS,
  ...THING_WRITING_FACTS,
] as const;
const ofBody = [...BODY_FACTS, ...BODY_TENDING_FACTS, ...BODY_READING_FACTS] as const;
const ofPlace = [...PLACE_FACTS, ...PLACE_STATE_FACTS] as const;

const isFactName = (value: unknown): value is PlainFactName =>
  has(ofThing, value) || has(ofBody, value) || has(ofPlace, value);

export function factKind(fact: PlainFactName): "thing" | "body" | "place" {
  if (has(ofThing, fact)) return "thing";
  return has(ofBody, fact) ? "body" : "place";
}

function phrase(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 120 && !/[\r\n\u2028\u2029]/u.test(trimmed)
    ? trimmed
    : undefined;
}

/** The value checked for `fact`, or undefined when it is not a valid value. */
export function factValue(fact: PlainFactName, value: unknown): PlainFactValue | undefined {
  switch (fact) {
    case "mass":
    case "bears":
      return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
    case "size":
      return has(FACT_SIZES, value) ? value : undefined;
    case "hands":
      return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 16
        ? value
        : undefined;
    case "people":
      return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 16
        ? value
        : undefined;
    case "reach":
      return has(FACT_REACHES, value) ? value : undefined;
    case "strength":
      return has(FACT_STRENGTHS, value) ? value : undefined;
    case "height":
      return has(FACT_HEIGHTS, value) ? value : undefined;
    case "light":
      return has(FACT_LIGHTS, value) ? value : undefined;
    case "wetness":
      return has(FACT_WETNESS, value) ? value : undefined;
    case "heat":
      return has(FACT_HEATS, value) ? value : undefined;
    case "holds":
      return has(FACT_POURABLES, value) ? value : undefined;
    case "sky":
      return has(FACT_SKIES, value) ? value : undefined;
    case "water":
      return has(FACT_WATERS, value) ? value : undefined;
    case "amount":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
        ? value
        : undefined;
    case "capacity":
      return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
    case "grip":
      return has(FACT_GRIPS, value) ? value : undefined;
    case "moves":
      return has(FACT_MOVES, value) ? value : undefined;
    case "footing":
      return has(FACT_FOOTINGS, value) ? value : undefined;
    case "feeds":
      return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10_000
        ? value
        : undefined;
    case "serves":
      return has(FACT_SERVICES, value) ? value : undefined;
    case "led":
      return has(FACT_LED, value) ? value : undefined;
    case "eats":
    case "reads": {
      if (!Array.isArray(value)) return undefined;
      const phrases = value.map(phrase);
      if (!phrases.every((each) => each !== undefined)) return undefined;
      return new Set(phrases).size === phrases.length ? phrases.sort(compareText) : undefined;
    }
    case "senses": {
      if (!Array.isArray(value) || !value.every((sense) => has(FACT_SENSES, sense)))
        return undefined;
      if (new Set(value).size !== value.length) return undefined;
      return FACT_SENSES.filter((sense) => value.includes(sense));
    }
    case "mends": {
      if (!Array.isArray(value) || !value.every((kind) => has(MATERIAL_KINDS, kind)))
        return undefined;
      if (new Set(value).size !== value.length) return undefined;
      return MATERIAL_KINDS.filter((kind) => value.includes(kind));
    }
    default:
      return phrase(value);
  }
}

const byIdentity = (left: PlainFactRecord, right: PlainFactRecord) =>
  compareText(left.subject, right.subject) || compareText(left.fact, right.fact);

/** `manifest.facts`: one entry per subject and fact, sorted by subject then fact. */
export function parseFacts(manifest: Record<string, unknown>): PlainFactRecord[] {
  if (!Object.hasOwn(manifest, "facts")) return [];
  const entries = array(manifest.facts, "manifest.facts").map((raw, index): PlainFactRecord => {
    const loc = `manifest.facts[${index}]`;
    const entry = exact(raw, ["subject", "fact", "status"], ["value", "secret"], loc);
    const subject = text(entry.subject, `${loc}.subject`);
    if (!isFactName(entry.fact)) return fail("MALFORMED_SOURCE", `${loc}.fact`, "expected a fact");
    const fact = entry.fact;
    if (!has(FACT_STATUSES, entry.status))
      return fail("MALFORMED_SOURCE", `${loc}.status`, "expected proposed, confirmed or sealed");
    const status = entry.status;
    if (Object.hasOwn(entry, "secret") && entry.secret !== true)
      fail("MALFORMED_SOURCE", `${loc}.secret`, "expected true; omit secret for a told fact");
    let value: PlainFactValue | undefined;
    if (Object.hasOwn(entry, "value")) {
      value = factValue(fact, entry.value);
      if (value === undefined)
        fail("MALFORMED_SOURCE", `${loc}.value`, `expected a valid ${fact} value`);
    } else if (status !== "proposed")
      fail("MALFORMED_SOURCE", `${loc}.value`, `a ${status} fact needs a value`);
    return {
      subject,
      fact,
      status,
      ...(value === undefined ? {} : { value }),
      ...(entry.secret === true ? { secret: true as const } : {}),
    };
  });
  entries.forEach((entry, index) => {
    const order = index === 0 ? 1 : byIdentity(entry, entries[index - 1]!);
    if (order === 0) fail("DUPLICATE_IDENTITY", `manifest.facts[${index}]`, "duplicate fact");
    if (order < 0) fail("MALFORMED_SOURCE", `manifest.facts[${index}]`, "not sorted");
  });
  // A holder's contents fit its capacity: what it holds needs a capacity, an amount a substance.
  const factOf = (subject: string, fact: PlainFactName) =>
    entries.find((entry) => entry.subject === subject && entry.fact === fact)?.value;
  entries.forEach((entry, index) => {
    const loc = `manifest.facts[${index}].value`;
    if (entry.fact === "holds" && factOf(entry.subject, "capacity") === undefined)
      fail("MALFORMED_SOURCE", loc, "a thing that holds something needs a capacity");
    if (entry.fact === "script" && factOf(entry.subject, "writing") === undefined)
      fail("MALFORMED_SOURCE", loc, "a script needs the writing that is in it");
    if (entry.fact !== "amount" || entry.value === undefined) return;
    if (factOf(entry.subject, "holds") === undefined)
      fail("MALFORMED_SOURCE", loc, "an amount needs what the thing holds");
    const capacity = factOf(entry.subject, "capacity");
    if (typeof capacity === "number" && (entry.value as number) > capacity)
      fail("MALFORMED_SOURCE", loc, "expected an amount within the capacity");
  });
  return entries;
}

interface Described {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** A thing or place whose missing facts a build may ask for. */
export interface FactSubject {
  readonly subject: string;
  readonly kind: "thing" | "place";
  readonly name: string;
  readonly description: string;
  readonly facts: readonly PlainFactName[];
}

/**
 * Refuses a fact whose subject is not of its kind in the visitor policy (a body is `visitor` or
 * one of `kinds`, the manifest's archetype ids), and returns each entity then each space, in
 * policy order, with the facts of its kind the record lacks.
 */
export function checkFacts(
  record: readonly PlainFactRecord[],
  policy:
    | { readonly entities: readonly Described[]; readonly spaces: readonly Described[] }
    | undefined,
  kinds: ReadonlySet<string> = new Set(),
): FactSubject[] {
  const things = new Set(policy?.entities.map((entity) => entity.id));
  const places = new Set(policy?.spaces.map((space) => space.id));
  record.forEach((entry, index) => {
    const kind = factKind(entry.fact);
    const known =
      kind === "thing"
        ? things.has(entry.subject)
        : kind === "place"
          ? places.has(entry.subject)
          : entry.subject === VISITOR_BODY || kinds.has(entry.subject);
    if (!policy || !known)
      fail("MALFORMED_SOURCE", `manifest.facts[${index}].subject`, "unknown subject");
  });
  if (!policy) return [];
  const recorded = new Set(record.map((entry) => `${entry.subject}\n${entry.fact}`));
  const subjects = (
    list: readonly Described[],
    kind: "thing" | "place",
    vocabulary: readonly PlainFactName[],
  ): FactSubject[] =>
    list.map((item) => ({
      subject: item.id,
      kind,
      name: item.name,
      description: item.description,
      facts: vocabulary.filter((fact) => !recorded.has(`${item.id}\n${fact}`)),
    }));
  return [
    ...subjects(policy.entities, "thing", THING_FACTS),
    ...subjects(policy.spaces, "place", PLACE_FACTS),
  ].filter((subject) => subject.facts.length > 0);
}

type Proposal = Readonly<Record<string, unknown>> | undefined;

/**
 * Each subject's answer per proposal port, held as a promise from the moment it is first asked
 * for, so the same port never asks about the same subject twice, even for builds running at once.
 */
const asked = new WeakMap<FactProposalPort, Map<string, Promise<Proposal>>>();

async function proposeOne(port: FactProposalPort, subject: FactSubject): Promise<Proposal> {
  try {
    const answer = await port.propose({ ...subject, facts: [...subject.facts] });
    if (answer.kind === "proposed" && isRecord(answer.values)) return answer.values;
  } catch {
    // A failed call records the facts as asked, without values.
  }
  return undefined;
}

/**
 * One proposal call per subject with missing facts, while the budget lasts; each missing fact is
 * recorded as proposed, with the answer's value when it is valid. Returns the merged, sorted record.
 */
export async function proposeFacts(
  subjects: readonly FactSubject[],
  record: readonly PlainFactRecord[],
  port: FactProposalPort | undefined,
): Promise<PlainFactRecord[]> {
  if (port && !(Number.isSafeInteger(port.budget) && port.budget >= 0))
    fail("MALFORMED_SOURCE", "ports.factProposal.budget", "expected a nonnegative integer");
  const result = record.map((entry) => ({ ...entry }));
  if (!port) return result;
  let outcomes = asked.get(port);
  if (!outcomes) asked.set(port, (outcomes = new Map()));
  let calls = 0;
  for (const subject of subjects) {
    // The whole request the model is sent: a subject renamed or redescribed is asked afresh.
    const key = JSON.stringify([
      subject.subject,
      subject.kind,
      subject.name,
      subject.description,
      subject.facts,
    ]);
    let outcome = outcomes.get(key);
    if (!outcome) {
      if (calls >= port.budget) continue;
      calls += 1;
      outcome = proposeOne(port, subject);
      outcomes.set(key, outcome);
    }
    const values = await outcome;
    for (const fact of subject.facts) {
      const value =
        values && Object.hasOwn(values, fact) ? factValue(fact, values[fact]) : undefined;
      result.push({
        subject: subject.subject,
        fact,
        status: "proposed",
        ...(value === undefined ? {} : { value }),
      });
    }
  }
  return result.sort(byIdentity);
}
