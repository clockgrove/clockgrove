import {
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  nonNegativeInteger,
  optional,
  record,
  string,
} from "./validation.js";

/**
 * What a character can believe someone did (`packages/kernel/docs/deeds.md`): took a thing that is
 * another's, forced a thing open, broke it, laid hands on a person, gave a thing, or gave one back.
 */
export const DEED_KINDS = ["took", "forced", "broke", "shoved", "gave", "returned"] as const;
export type DeedKind = (typeof DEED_KINDS)[number];

/** How a character came by a belief. `trace` is held for marks left on things; nothing makes one yet. */
export const DEED_SOURCES = ["seen", "heard", "told", "trace"] as const;
export type DeedSource = (typeof DEED_SOURCES)[number];

export const DEED_HEIGHTS = ["short", "ordinary", "tall"] as const;
export type DeedHeight = (typeof DEED_HEIGHTS)[number];

/** A deed's ID, the subject of every belief about it: `deed:` and a lowercase SHA-256 hex digest. */
export const DEED_ID_PATTERN = /^deed:[0-9a-f]{64}$/;

/** What the ear had of a deed done elsewhere: where the hearer stood, how far, and which way. */
export interface HeardDeed {
  readonly at: string;
  /** Exits between the hearer and the sound. */
  readonly distance: number;
  /** The space the sound came from the side of. */
  readonly way?: string;
}

/** Who did it, as far as is known: the person, or only how tall. At least one is given. */
export interface ClaimedDoer {
  readonly personId?: string;
  readonly height?: DeedHeight;
}

/** What one character tells another of a deed. An absent member is one the teller does not say. */
export interface DeedClaim {
  /** The simulation time it was done. */
  readonly at: number;
  /** The world's revision once it was done, which orders the deeds of one moment. */
  readonly atRevision?: number;
  readonly placeId?: string;
  readonly heard?: HeardDeed;
  readonly thingId?: string;
  /** Only some of the thing was taken or given, as a portion of a dish: the rest is still there. */
  readonly part?: true;
  /** Whose thing or person it was; for a gift, who it was given to. */
  readonly ownerId?: string;
  readonly doer?: ClaimedDoer;
}

/** How a character came by one part of a belief, and how sure it is of that part. */
export interface BelievedPart {
  readonly confidence: number;
  readonly source: DeedSource;
  readonly tellerId?: string;
  /** The simulation time its holder came to believe it. */
  readonly since: number;
}

/** Who a character believes did it, with a certainty and source of its own. */
export interface BelievedDoer extends ClaimedDoer, BelievedPart {}

/**
 * What a belief about a deed holds beside the belief's own confidence, which is how sure its holder
 * is that the deed happened. An absent member is one its holder does not know.
 */
export interface BelievedDeed extends Omit<DeedClaim, "doer"> {
  readonly doer?: BelievedDoer;
  /**
   * How its holder knows the place, the thing and whose it was, by the least sure of them; absent
   * when it knows them as it knows of the deed.
   */
  readonly details?: BelievedPart;
  readonly source: DeedSource;
  /** Who told it; present exactly when `source` is `told`. */
  readonly tellerId?: string;
  /** The simulation time its holder first came to believe it. */
  readonly since: number;
}

export function isDeedKind(relation: unknown): relation is DeedKind {
  return (DEED_KINDS as readonly unknown[]).includes(relation);
}

const CLAIM_MEMBERS = [
  "atRevision",
  "placeId",
  "heard",
  "thingId",
  "part",
  "ownerId",
  "doer",
] as const;

function decodeHeard(value: unknown, path: string): HeardDeed {
  const input = record(value, path);
  exactKeys(input, ["at", "distance"], ["way"], path);
  const way = optional(input, "way", string, path);
  return freeze({
    at: string(input.at, `${path}.at`),
    distance: nonNegativeInteger(input.distance, `${path}.distance`),
    ...(way === undefined ? {} : { way }),
  });
}

function decodeWho(input: Record<string, unknown>, path: string): ClaimedDoer {
  const personId = optional(input, "personId", string, path);
  const height = optional(input, "height", (value, at) => literal(value, DEED_HEIGHTS, at), path);
  if (personId === undefined && height === undefined)
    throw new ContractDecodeError(path, "expected a person or a height");
  return {
    ...(personId === undefined ? {} : { personId }),
    ...(height === undefined ? {} : { height }),
  };
}

function decodeSource(input: Record<string, unknown>, path: string) {
  const source = literal(input.source, DEED_SOURCES, `${path}.source`);
  const tellerId = optional(input, "tellerId", string, path);
  if ((source === "told") !== (tellerId !== undefined))
    throw new ContractDecodeError(`${path}.tellerId`, "required exactly for a told source");
  return { source, ...(tellerId === undefined ? {} : { tellerId }) };
}

function decodePart(input: Record<string, unknown>, path: string): BelievedPart {
  const confidence = nonNegativeInteger(input.confidence, `${path}.confidence`);
  if (confidence > 10000)
    throw new ContractDecodeError(`${path}.confidence`, "expected at most 10000 basis points");
  return {
    confidence,
    ...decodeSource(input, path),
    since: nonNegativeInteger(input.since, `${path}.since`),
  };
}

function decodeBelievedDoer(value: unknown, path: string): BelievedDoer {
  const input = record(value, path);
  exactKeys(input, ["confidence", "source", "since"], ["personId", "height", "tellerId"], path);
  return freeze({ ...decodeWho(input, path), ...decodePart(input, path) });
}

function decodeDetails(value: unknown, path: string): BelievedPart {
  const input = record(value, path);
  exactKeys(input, ["confidence", "source", "since"], ["tellerId"], path);
  return freeze(decodePart(input, path));
}

function decodeWhat(input: Record<string, unknown>, path: string): Omit<DeedClaim, "doer"> {
  const atRevision = optional(input, "atRevision", nonNegativeInteger, path);
  const placeId = optional(input, "placeId", string, path);
  const heard = optional(input, "heard", decodeHeard, path);
  const thingId = optional(input, "thingId", string, path);
  const part = input.part;
  if (part !== undefined && (part !== true || thingId === undefined))
    throw new ContractDecodeError(`${path}.part`, "expected true, beside a thing");
  const ownerId = optional(input, "ownerId", string, path);
  return {
    at: nonNegativeInteger(input.at, `${path}.at`),
    ...(atRevision === undefined ? {} : { atRevision }),
    ...(placeId === undefined ? {} : { placeId }),
    ...(heard === undefined ? {} : { heard }),
    ...(thingId === undefined ? {} : { thingId }),
    ...(part === undefined ? {} : { part }),
    ...(ownerId === undefined ? {} : { ownerId }),
  };
}

/** Decodes what `social.tell` says of a deed; any breach throws `ContractDecodeError`. */
export function decodeDeedClaim(value: unknown, path = "deed"): DeedClaim {
  const input = record(value, path);
  exactKeys(input, ["at"], CLAIM_MEMBERS, path);
  const doer = optional(
    input,
    "doer",
    (who, at) => {
      const claimed = record(who, at);
      exactKeys(claimed, [], ["personId", "height"], at);
      return freeze(decodeWho(claimed, at));
    },
    path,
  );
  return freeze({ ...decodeWhat(input, path), ...(doer === undefined ? {} : { doer }) });
}

/** Decodes the `deed` member of a `BeliefRevised` payload; any breach throws. */
export function decodeBelievedDeed(value: unknown, path = "deed"): BelievedDeed {
  const input = record(value, path);
  exactKeys(input, ["at", "source", "since"], [...CLAIM_MEMBERS, "details", "tellerId"], path);
  const doer = optional(input, "doer", decodeBelievedDoer, path);
  const details = optional(input, "details", decodeDetails, path);
  return freeze({
    ...decodeWhat(input, path),
    ...(doer === undefined ? {} : { doer }),
    ...(details === undefined ? {} : { details }),
    ...decodeSource(input, path),
    since: nonNegativeInteger(input.since, `${path}.since`),
  });
}

/**
 * What a belief about a deed says, with every ID a word of its own so that search and disclosure
 * rules find it. `confidence` is the belief's own: who did it, and what it was done to, say how they
 * are known when that is otherwise or less surely than the deed is. `clockgrove.cognitive_search_text` says the same in SQL.
 */
export function deedWords(
  kind: DeedKind,
  deed: BelievedDeed,
  confidence: number,
  nameOf: (id: string) => string = (id) => id,
): string {
  const { doer, details, thingId, part, ownerId, placeId, heard, source, tellerId } = deed;
  const who =
    doer?.personId !== undefined
      ? nameOf(doer.personId)
      : doer?.height !== undefined
        ? `someone ${doer.height}`
        : "someone";
  const link = kind === "gave" || kind === "returned" ? "to" : kind === "shoved" ? "" : "of";
  const from = (known: Pick<BelievedPart, "source" | "tellerId">) =>
    known.tellerId === undefined ? known.source : `told by ${nameOf(known.tellerId)}`;
  const apart = (label: string, known: BelievedPart | undefined) =>
    known === undefined ||
    (known.source === source && known.tellerId === tellerId && known.confidence >= confidence)
      ? ""
      : `; ${label}: ${from(known)}, confidence ${known.confidence}`;
  const said = [
    who,
    kind,
    ...(part ? ["some of"] : []),
    ...(kind === "shoved" ? [] : [thingId === undefined ? "something" : nameOf(thingId)]),
    ...(ownerId === undefined
      ? kind === "shoved"
        ? ["someone"]
        : []
      : [...(link === "" ? [] : [link]), nameOf(ownerId)]),
    ...(placeId === undefined ? [] : ["in", nameOf(placeId)]),
    ...(heard?.way === undefined ? [] : ["toward", nameOf(heard.way)]),
    from(deed),
  ].join(" ");
  return said + apart("who", doer) + apart("what", details);
}
