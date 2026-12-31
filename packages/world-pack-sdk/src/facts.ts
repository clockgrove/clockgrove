import { FACT_HEATS, FACT_SIZES, FACT_WETNESS } from "@clockgrove/domain";

export { FACT_SIZES, MATERIAL_KINDS, type MaterialKind, materialRules } from "@clockgrove/domain";

import { fail, type PolicyConflicts, type Report, readAll, readTogether } from "./errors.js";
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
  "propulsion",
  "riderMass",
  "spanMm",
  "runsOn",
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
export const FACT_REACHES = ["short", "ordinary", "long"] as const;
export const FACT_STRENGTHS = ["weak", "ordinary", "strong"] as const;
export const FACT_HEIGHTS = ["short", "ordinary", "tall"] as const;
export const FACT_SENSES = ["sight", "touch", "smell", "hearing", "taste"] as const;
export const FACT_LIGHTS = ["dark", "dim", "bright"] as const;
export { FACT_HEATS, FACT_WETNESS };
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
export type PlainFactValue = number | string | readonly string[];

export interface PlainFactRecord {
  readonly subject: string;
  readonly fact: PlainFactName;
  readonly status: (typeof FACT_STATUSES)[number];
  /** Absent only on a proposal the model gave no usable answer for: asked, never asked again, never told. */
  readonly value?: PlainFactValue;
  readonly secret?: true;
}

/** The default when no visitor bodies are declared. A character's body is recorded under its kind: its archetype id. */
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
    case "propulsion":
      return has(["pull", "row", "ride", "drive"] as const, value) ? value : undefined;
    case "spanMm":
    case "riderMass":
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
      return phrase(value);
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
    case "runsOn":
    case "eats":
    case "reads": {
      if (!Array.isArray(value) || (fact === "runsOn" && !value.length)) return undefined;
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
      if (
        !Array.isArray(value) ||
        !value.every((kind) => typeof kind === "string" && phrase(kind) === kind)
      )
        return undefined;
      if (new Set(value).size !== value.length) return undefined;
      return [...value].sort(compareText);
    }
    default:
      return phrase(value);
  }
}

const byIdentity = (left: PlainFactRecord, right: PlainFactRecord) =>
  compareText(left.subject, right.subject) || compareText(left.fact, right.fact);

/** `manifest.facts`: one entry per subject and fact, sorted by subject then fact. */
export function parseFacts(manifest: Record<string, unknown>, report: Report): PlainFactRecord[] {
  if (!Object.hasOwn(manifest, "facts")) return [];
  const code = "MALFORMED_SOURCE";
  const entries = readAll(report, array(manifest.facts, "manifest.facts"), (raw, index) =>
    readTogether<PlainFactRecord>((attempt, tell) => {
      const loc = `manifest.facts[${index}]`;
      const known = ["subject", "fact", "status"];
      const entry = exact(raw, known, ["value", "secret"], loc, undefined, tell);
      const subject = attempt(() => text(entry.subject, `${loc}.subject`));
      const fact = isFactName(entry.fact) ? entry.fact : undefined;
      if (!fact) tell(code, `${loc}.fact`, "expected a fact");
      const status = has(FACT_STATUSES, entry.status) ? entry.status : undefined;
      if (!status) tell(code, `${loc}.status`, "expected proposed, confirmed or sealed");
      if (Object.hasOwn(entry, "secret") && entry.secret !== true)
        tell(code, `${loc}.secret`, "expected true; omit secret for a told fact");
      let value: PlainFactValue | undefined;
      if (Object.hasOwn(entry, "value")) {
        value = fact && factValue(fact, entry.value);
        if (fact && value === undefined)
          tell(code, `${loc}.value`, `expected a valid ${fact} value`);
      } else if (status && status !== "proposed")
        tell(code, `${loc}.value`, `a ${status} fact needs a value`);
      return {
        subject,
        fact,
        status,
        ...(value === undefined ? {} : { value }),
        ...(entry.secret === true ? { secret: true as const } : {}),
      };
    }),
  );
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const loc = `manifest.facts[${index}]`;
    const key = JSON.stringify([entry.subject, entry.fact]);
    if (seen.has(key)) report("DUPLICATE_IDENTITY", loc, "duplicate fact");
    else if (index && byIdentity(entry, entries[index - 1]!) < 0) report(code, loc, "not sorted");
    seen.add(key);
  });
  // A holder's contents fit its capacity: what it holds needs a capacity, an amount a substance.
  const factOf = (subject: string, fact: PlainFactName) =>
    entries.find((entry) => entry.subject === subject && entry.fact === fact)?.value;
  entries.forEach((entry, index) => {
    const loc = `manifest.facts[${index}].value`;
    if (["propulsion", "runsOn", "riderMass"].includes(entry.fact)) {
      for (const required of [
        "propulsion",
        "people",
        "runsOn",
        "riderMass",
        "mass",
        "bears",
      ] as const)
        if (factOf(entry.subject, required) === undefined)
          report(code, loc, `a carrier needs ${required}`);
    }
    if (entry.fact === "holds" && factOf(entry.subject, "capacity") === undefined)
      report(code, loc, "a thing that holds something needs a capacity");
    if (entry.fact === "script" && factOf(entry.subject, "writing") === undefined)
      report(code, loc, "a script needs the writing that is in it");
    if (entry.fact !== "amount" || entry.value === undefined) return;
    if (factOf(entry.subject, "holds") === undefined)
      report(code, loc, "an amount needs what the thing holds");
    const capacity = factOf(entry.subject, "capacity");
    if (typeof capacity === "number" && (entry.value as number) > capacity)
      report(code, loc, "expected an amount within the capacity");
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
 * Refuses a fact whose subject is not of its kind in the visitor policy (a body is a visitor body id or
 * one of `kinds`, the manifest's archetype ids), and returns each entity then each space, in
 * policy order, with the facts of its kind the record lacks.
 */
export function checkFacts(
  record: readonly PlainFactRecord[],
  policy:
    | {
        readonly entities: readonly Described[];
        readonly spaces: readonly Described[];
        readonly carrying?: boolean;
        readonly bodies?: readonly { readonly id: string }[];
      }
    | undefined,
  kinds: ReadonlySet<string> = new Set(),
): FactSubject[] {
  return collectFactSubjects(record, policy, kinds, fail);
}

export function collectFactSubjects(
  record: readonly PlainFactRecord[],
  policy: Parameters<typeof checkFacts>[1],
  kinds: ReadonlySet<string>,
  report: PolicyConflicts["report"],
): FactSubject[] {
  const bodies = new Set(policy?.bodies?.map(({ id }) => id) ?? [VISITOR_BODY]);
  const things = new Set(policy?.entities.map((entity) => entity.id));
  const places = new Set(policy?.spaces.map((space) => space.id));
  record.forEach((entry, index) => {
    if (entry.fact === "propulsion" && !policy?.carrying)
      report(
        "MALFORMED_SOURCE",
        `manifest.facts[${index}].subject`,
        "a carrier needs carrying enabled",
      );
    const kind = factKind(entry.fact);
    const known =
      kind === "thing"
        ? things.has(entry.subject)
        : kind === "place"
          ? places.has(entry.subject)
          : bodies.has(entry.subject) || kinds.has(entry.subject);
    if (!policy || !known)
      report("MALFORMED_SOURCE", `manifest.facts[${index}].subject`, "unknown subject");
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
    // Material is an authored id. A proposal receives the description, never the material decision.
    ...subjects(
      policy.entities,
      "thing",
      THING_FACTS.filter((fact) => fact !== "material"),
    ),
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
  missing: Pick<FactSubject, "subject" | "facts">[],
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
      if (calls >= port.budget) {
        missing.push({ subject: subject.subject, facts: subject.facts });
        continue;
      }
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
