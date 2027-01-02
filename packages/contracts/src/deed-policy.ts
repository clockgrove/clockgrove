import { RELATIONSHIP_TYPES, type RelationshipType } from "./cognitive-events.js";
import { DEED_KINDS, type DeedKind } from "./deeds.js";
import {
  ContractDecodeError,
  each,
  exactKeys,
  freeze,
  integer,
  literal,
  literalVersion,
  nonNegativeInteger,
  optional,
  record,
  string,
  together,
} from "./validation.js";

/** The pack resource type that says what deeds do to regard. */
export const DEED_POLICY_TYPE = "clockgrove.deed-policy";

/** What believing one deed of a person surely does to regard for them, in signed basis points. */
export interface DeedRegard extends Readonly<Record<RelationshipType, number>> {
  /** Set by the decoder for a weight supplied by the pack, even if equal to the default. */
  readonly authored?: true;
  /** Simulation milliseconds over which it fades evenly to nothing; `null` holds for good. */
  readonly fadesOverMs: number | null;
}

/**
 * Where regard turns into how a character answers someone, in basis points. Distrust is how far
 * what they did has lowered its trust in them, whatever that trust was.
 */
export interface DeedResponses {
  /** At this distrust it asks them about what it believes first. */
  readonly questionAtDistrust: number;
  /** At this distrust it will not help them. */
  readonly refuseAtDistrust: number;
  /** At this fear it wants nothing to do with them. */
  readonly avoidAtFear: number;
}

const ENCOUNTERS = ["tell", "forgive", "fetch", "guard", "warn"] as const;
export type DeedEncounter = (typeof ENCOUNTERS)[number];

/** A decoded `clockgrove.deed-policy` (`packages/kernel/docs/deeds.md`). */
export interface DeedPolicy {
  /** How sure a deed's witness is of it, by how it was perceived. */
  readonly confidence: Readonly<{ seen: number; heard: number }>;
  readonly regard: Readonly<Record<DeedKind, DeedRegard>>;
  readonly responses: DeedResponses;
  readonly lines?: { readonly refuse?: string; readonly question?: string };
  /** Only listed choices are available. Omission leaves ordinary regard unchanged. */
  readonly encounters?: readonly DeedEncounter[];
}

const WEEK_MS = 604_800_000;
const NONE = { trust: 0, affection: 0, familiarity: 0, fear: 0 };
const PROPERTY = { ...NONE, trust: -6667, fadesOverMs: WEEK_MS };
const KINDNESS = { ...NONE, trust: 2500, fear: -2500, fadesOverMs: WEEK_MS };

/** The engine's policy for a pack without one. `packages/kernel/docs/deeds.md` sources each number. */
export const DEFAULT_DEED_POLICY: DeedPolicy = freeze({
  confidence: freeze({ seen: 9000, heard: 9000 }),
  regard: freeze({
    took: freeze(PROPERTY),
    forced: freeze(PROPERTY),
    broke: freeze(PROPERTY),
    shoved: freeze({ ...PROPERTY, fear: 6667 }),
    gave: freeze({ ...KINDNESS, affection: 2500 }),
    returned: freeze(KINDNESS),
    promised: freeze({ ...NONE, fadesOverMs: null }),
    released: freeze({ ...NONE, fadesOverMs: null }),
    kept: freeze({ ...NONE, trust: KINDNESS.trust, fadesOverMs: WEEK_MS }),
    defaulted: freeze(PROPERTY),
  }),
  responses: freeze({ questionAtDistrust: 1, refuseAtDistrust: 5000, avoidAtFear: 5000 }),
});

function points(value: unknown, path: string, min = 0): number {
  const point = integer(value, path);
  if (point < min || point > 10000)
    throw new ContractDecodeError(path, `expected basis points from ${min} to 10000`);
  return point;
}

function decodeRegard(value: unknown, path: string): DeedRegard {
  return together<DeedRegard>((attempt) => {
    const input = record(value, path);
    exactKeys(input, ["fadesOverMs"], RELATIONSHIP_TYPES, path, attempt);
    const fades = input.fadesOverMs;
    attempt(() => {
      if (fades !== null && nonNegativeInteger(fades, `${path}.fadesOverMs`) === 0)
        throw new ContractDecodeError(
          `${path}.fadesOverMs`,
          "expected null or a positive duration",
        );
    });
    const weights = { ...NONE };
    for (const type of RELATIONSHIP_TYPES)
      weights[type] =
        attempt(() => optional(input, type, (weight, at) => points(weight, at, -10000), path)) ??
        weights[type];
    return freeze({ ...weights, authored: true, fadesOverMs: fades as number | null });
  });
}

/**
 * Decodes a `clockgrove.deed-policy` resource (schema version 1); any breach throws
 * `ContractDecodeError`. Each absent part is `DEFAULT_DEED_POLICY`'s.
 */
export function decodeDeedPolicy(value: unknown, path = "policy"): DeedPolicy {
  return together<DeedPolicy>((attempt) => {
    const input = record(value, path);
    exactKeys(
      input,
      ["type", "schemaVersion"],
      ["confidence", "regard", "responses", "encounters", "lines"],
      path,
      attempt,
    );
    attempt(() => literal(input.type, [DEED_POLICY_TYPE], `${path}.type`));
    attempt(() => literalVersion(input.schemaVersion, 1, `${path}.schemaVersion`));
    const part = <T>(key: string, decode: (value: unknown, path: string) => T) =>
      attempt(() => optional(input, key, decode, path));
    const confidence = part("confidence", decodeConfidence);
    const regard = part("regard", decodeRegards);
    const responses = part("responses", decodeResponses);
    const lines = part("lines", decodeLines);
    const encounters = part("encounters", (raw, at) => {
      const choices = each(raw, at, (item, key) => literal(item, ENCOUNTERS, key));
      if (new Set(choices).size !== choices.length)
        throw new ContractDecodeError(at, "expected distinct encounter choices");
      return choices;
    });
    return freeze({
      ...(lines && { lines }),
      ...(encounters === undefined ? {} : { encounters }),
      confidence: confidence ?? DEFAULT_DEED_POLICY.confidence,
      regard: regard ?? DEFAULT_DEED_POLICY.regard,
      responses: responses ?? DEFAULT_DEED_POLICY.responses,
    });
  });
}

function decodeConfidence(raw: unknown, at: string): DeedPolicy["confidence"] {
  return together<DeedPolicy["confidence"]>((attempt) => {
    const given = record(raw, at);
    exactKeys(given, ["seen", "heard"], [], at, attempt);
    return freeze({
      seen: attempt(() => points(given.seen, `${at}.seen`)),
      heard: attempt(() => points(given.heard, `${at}.heard`)),
    });
  });
}

function decodeRegards(raw: unknown, at: string): DeedPolicy["regard"] {
  return together<DeedPolicy["regard"]>((attempt) => {
    const given = record(raw, at);
    exactKeys(given, [], DEED_KINDS, at, attempt);
    const decoded = { ...DEFAULT_DEED_POLICY.regard };
    for (const kind of DEED_KINDS)
      decoded[kind] = attempt(() => optional(given, kind, decodeRegard, at)) ?? decoded[kind];
    return freeze(decoded);
  });
}

function decodeResponses(raw: unknown, at: string): DeedResponses {
  return together<DeedResponses>((attempt) => {
    const given = record(raw, at);
    exactKeys(given, ["questionAtDistrust", "refuseAtDistrust", "avoidAtFear"], [], at, attempt);
    const threshold = (key: keyof DeedResponses) =>
      attempt(() => points(given[key], `${at}.${key}`, 1));
    return freeze({
      questionAtDistrust: threshold("questionAtDistrust"),
      refuseAtDistrust: threshold("refuseAtDistrust"),
      avoidAtFear: threshold("avoidAtFear"),
    });
  });
}

function decodeLines(raw: unknown, at: string): NonNullable<DeedPolicy["lines"]> {
  return together<NonNullable<DeedPolicy["lines"]>>((attempt) => {
    const given = record(raw, at);
    exactKeys(given, [], ["refuse", "question"], at, attempt);
    const line = (value: unknown, key: string) => {
      const words = string(value, key);
      if (!words.trim()) throw new ContractDecodeError(key, "expected words");
      return words;
    };
    const refuse = attempt(() => optional(given, "refuse", line, at));
    const question = attempt(() => optional(given, "question", line, at));
    return freeze({ ...(refuse && { refuse }), ...(question && { question }) });
  });
}
