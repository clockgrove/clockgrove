import type { BeliefRevisedPayload, EpisodeRecordedPayload } from "./cognitive-events.js";
import { type BelievedDeed, deedWords, isDeedKind } from "./deeds.js";
import { decodeOpaqueId } from "./ids.js";
import type { ReplySource } from "./reply-sources.js";
import {
  ContractDecodeError,
  each,
  exactKeys,
  freeze,
  literal,
  literalVersion,
  optional,
  record,
  string,
  together,
} from "./validation.js";

export const DISCLOSURE_POLICY_TYPE = "clockgrove.disclosure-policy";
/** Issue 486: 20 short memories fit the retrieval share of a turn's 4,096 estimated tokens. */
export const ACTOR_MEMORY_CANDIDATE_LIMIT = 20;

const MEMORY_KINDS = ["belief", "episode"] as const;
export type DisclosureMemoryKind = (typeof MEMORY_KINDS)[number];

export interface DisclosureRule {
  readonly id: string;
  readonly kinds?: readonly DisclosureMemoryKind[];
  readonly about?: readonly string[];
}

export interface ActorDisclosure {
  readonly actorId: string;
  readonly retrievalScopes?: readonly (
    | "session"
    | "actor"
    | "relationship"
    | "space"
    | "neighbourhood"
    | "world"
  )[];
  readonly withhold: readonly DisclosureRule[];
}

export interface DisclosurePolicy {
  readonly type: typeof DISCLOSURE_POLICY_TYPE;
  readonly schemaVersion: 1;
  readonly actors: readonly ActorDisclosure[];
}

// Issue 738: the actor bound serves a small pack. The other bounds keep per-memory matching bounded.
const MAX_DISCLOSURE_ACTORS = 256;
const MAX_DISCLOSURE_RULES = 16;
const MAX_DISCLOSURE_OBJECTS = 16;
const DISCLOSURE_RULE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

function uniqueList<T>(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
  decode: (item: unknown, itemPath: string) => T,
  key: (item: T) => string,
): readonly T[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum)
    throw new ContractDecodeError(path, `expected an array of ${minimum} to ${maximum} entries`);
  const seen = new Set<string>();
  return each(value, path, (item, itemPath) => {
    const entry = decode(item, itemPath);
    const id = key(entry);
    if (seen.has(id)) throw new ContractDecodeError(itemPath, "duplicate entry");
    seen.add(id);
    return entry;
  });
}

function decodeRule(value: unknown, path: string): DisclosureRule {
  return together<DisclosureRule>((attempt) => {
    const rule = record(value, path);
    exactKeys(rule, ["id"], ["kinds", "about"], path, attempt);
    const id = attempt(() => {
      const id = string(rule.id, `${path}.id`);
      if (!DISCLOSURE_RULE_ID.test(id))
        throw new ContractDecodeError(
          `${path}.id`,
          "expected a lowercase rule ID of up to 64 characters",
        );
      return id;
    });
    const some = <T>(
      key: string,
      maximum: number,
      decode: (item: unknown, itemPath: string) => T,
    ) =>
      attempt(() =>
        optional(rule, key, (items, at) => uniqueList(items, at, 1, maximum, decode, String), path),
      );
    const kinds = some("kinds", MEMORY_KINDS.length, (item, loc) =>
      literal(item, MEMORY_KINDS, loc),
    );
    const about = some("about", MAX_DISCLOSURE_OBJECTS, (item, loc) =>
      decodeOpaqueId(item, "ObjectId", loc),
    );
    if (!("kinds" in rule) && !("about" in rule))
      throw new ContractDecodeError(path, "expected kinds, about, or both");
    return freeze({
      id,
      ...(kinds === undefined ? {} : { kinds }),
      ...(about === undefined ? {} : { about }),
    });
  });
}

function decodeActor(value: unknown, path: string): ActorDisclosure {
  return together<ActorDisclosure>((attempt) => {
    const actor = record(value, path);
    exactKeys(actor, ["actorId", "withhold"], ["retrievalScopes"], path, attempt);
    const actorId = attempt(() => decodeOpaqueId(actor.actorId, "ObjectId", `${path}.actorId`));
    const withhold = attempt(() =>
      uniqueList(
        actor.withhold,
        `${path}.withhold`,
        0,
        MAX_DISCLOSURE_RULES,
        decodeRule,
        (rule) => rule.id,
      ),
    );
    const retrievalScopes =
      actor.retrievalScopes === undefined
        ? undefined
        : attempt(() =>
            uniqueList(
              actor.retrievalScopes,
              `${path}.retrievalScopes`,
              0,
              6,
              (value, at) =>
                literal(
                  value,
                  ["session", "actor", "relationship", "space", "neighbourhood", "world"] as const,
                  at,
                ),
              (scope) => scope,
            ),
          );
    return freeze({
      actorId,
      withhold,
      ...(retrievalScopes === undefined ? {} : { retrievalScopes }),
    });
  });
}

/** Decodes the immutable pack resource. The SDK separately checks its pack references. */
export function decodeDisclosurePolicy(value: unknown, path = "disclosure"): DisclosurePolicy {
  return together<DisclosurePolicy>((attempt) => {
    const input = record(value, path);
    exactKeys(input, ["type", "schemaVersion", "actors"], [], path, attempt);
    attempt(() => literal(input.type, [DISCLOSURE_POLICY_TYPE], `${path}.type`));
    attempt(() => literalVersion(input.schemaVersion, 1, `${path}.schemaVersion`));
    const actors = attempt(() =>
      uniqueList(
        input.actors,
        `${path}.actors`,
        0,
        MAX_DISCLOSURE_ACTORS,
        decodeActor,
        (actor) => actor.actorId,
      ),
    );
    return freeze({ type: DISCLOSURE_POLICY_TYPE, schemaVersion: 1, actors });
  });
}

/** The earliest rule whose selectors match this scoped memory. */
export function withholdingRule(
  policy: ActorDisclosure,
  kind: DisclosureMemoryKind,
  indexedText: string,
): string | undefined {
  const words = new Set(indexedText.split(/\s+/u));
  return policy.withhold.find(
    (rule) =>
      (rule.kinds === undefined || rule.kinds.includes(kind)) &&
      (rule.about === undefined || rule.about.some((object) => words.has(object))),
  )?.id;
}

/** Begins the id of a rule made from a character's stance; no pack's own rule can have it. */
const STANCE_RULE = "stance:";

/**
 * An actor's disclosure with what its stances keep back too: memories of the things each is about. The
 * first rule that matches is the one recorded, so a stance's come first and stay unmentioned.
 */
export function withStances(
  disclosure: ActorDisclosure | undefined,
  actorId: string,
  guarded: readonly { readonly id: string; readonly about: readonly string[] }[],
): ActorDisclosure | undefined {
  if (guarded.length === 0) return disclosure;
  return {
    actorId,
    ...disclosure,
    withhold: [
      ...guarded.map(({ id, about }) => ({ id: `${STANCE_RULE}${id}`, about })),
      ...(disclosure?.withhold ?? []),
    ],
  };
}

/** Whether a memory a rule keeps back is owned up to. A stance's is not: that would give it away. */
export const ownsUpTo = (ruleId: string | undefined): boolean =>
  ruleId?.startsWith(STANCE_RULE) !== true;

export const MEMORY_WITHHOLDING_NOTICE = "I am withholding something I remember.";

/** Machine references and scene syntax have no spoken form. */
const REFERENCE =
  /\b(?:[\w.-]+@\d+|[\w-]+(?:\.[\w-]+)+|(?:persona|episode|belief|event|object|actor|source|tool|scene):[\w.:-]+|persona-guest-[\w-]+|[0-9a-f]{32,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/giu;
const SCENE =
  /(?:^|\s)(?:- \S+:|Scene(?: revision\b|:)|\(\d+ more perceived, not listed\)|\[tool:|(?:belief|episode) \S+\.\S+)/u;
// A dot can also separate initials, a decimal, sentences or a web address.
function dottedProse(token: string, at: number, text: string): boolean {
  if (!token.includes(".") || /[:@]/u.test(token)) return false;
  return (
    /^\d+\.\d+$/u.test(token) ||
    /^[a-z](?:\.[a-z])+$/iu.test(token) ||
    /\.[A-Z]/u.test(token) ||
    /^(?:www\.)|\.(?:com|org|net|edu|gov)$/iu.test(token) ||
    text.endsWith("://", at)
  );
}

export function isSpeech(text: string): boolean {
  return (
    text.trim() !== "" &&
    !SCENE.test(text) &&
    Array.from(text.matchAll(REFERENCE)).every((match) => dottedProse(match[0], match.index, text))
  );
}

/** A memory may still name participants with no public label. Never derive a name from an id. */
export function memoryClaim(text: string, actorId: string, personaId: string): string | undefined {
  if (SCENE.test(text) || /@\d+/u.test(text)) return;
  const claim = text.replace(REFERENCE, (id, at: number) => {
    if (id !== actorId && id !== personaId && dottedProse(id, at, text)) return id;
    if (id === actorId) {
      if (at === 0) return "I";
      return text.startsWith("I believe ") && text.slice(at + id.length).startsWith(" (")
        ? "for me"
        : "me";
    }
    if (id === personaId) return "you";
    const before = text.slice(0, at);
    if (before.endsWith("in ")) return "that place";
    if (
      id.startsWith("persona") ||
      before.endsWith("involving ") ||
      (before.startsWith("There was a conversation involving ") && before.endsWith(", "))
    )
      return "someone";
    return "it";
  });
  if (!isSpeech(claim)) return;
  return claim.replace(
    /^There was a conversation involving ([^,]+), ([^,]+?)(?= in |$)/u,
    (original, first, second) => {
      if (first === "someone" && second === "someone")
        return "There was a conversation between two people";
      if (first === "me") return `There was a conversation between ${second} and me`;
      if (second === "me") return `There was a conversation between ${first} and me`;
      return original;
    },
  );
}

/** Reply sources stay beside the claims for a later question about how they are known. */
export function scriptedMemoryAnswer(
  sources: readonly Pick<ReplySource, "claim" | "words">[],
  withheld: number,
): string {
  const answer =
    sources.length === 0
      ? "I don't know."
      : `I remember: ${sources
          .map(({ claim }, index) =>
            index === sources.length - 1 || /[.!?]$/u.test(claim) ? claim : `${claim};`,
          )
          .join(" ")
          .replace(/([^.?!])$/u, "$1.")}`;
  return withheld > 0 ? `${answer} ${MEMORY_WITHHOLDING_NOTICE}` : answer;
}

/** Generic model-free speech shared by hosted and local first-turn fixtures. */
export function scriptedConversationText(
  caretakerMessages: number,
  communicationStyle?: string,
): string {
  return `${communicationStyle === undefined || !isSpeech(communicationStyle) ? "" : `[${communicationStyle}] `}Scripted fixture reply: you have said ${caretakerMessages} ${
    caretakerMessages === 1 ? "thing" : "things"
  } to me in this conversation.`;
}

export function isScriptedQuestion(input: string): boolean {
  const text = input.trim();
  return text.endsWith("?") && !text.startsWith("fixture:");
}

/** What a question calls such a memory. Never what a photo or a recording says. */
const EPISODE_LABELS: Readonly<Record<string, string>> = {
  "visitor.sense": " light",
  "visitor.media": " photo photograph picture film recording",
};

/** Mirrors the indexed text in `clockgrove.cognitive_search_text`. */
export function memorySearchText(
  ...[kind, payload]:
    | [kind: "belief", payload: BeliefRevisedPayload]
    | [kind: "episode", payload: EpisodeRecordedPayload]
): string {
  if (kind === "episode")
    return `episode ${payload.sourceEventType}${EPISODE_LABELS[payload.sourceEventType] ?? ""} ${payload.participants.join(" ")} in ${payload.place.spaceId}`;
  return `belief ${beliefWords(payload.plan ? { proposition: payload.proposition, confidence: payload.confidence } : payload)} (${payload.status}, confidence ${payload.confidence})`;
}

/**
 * What a belief says, without how sure its holder is of the whole: for a deed, who did what, who
 * told it, and how it knows any part it does not know as it knows of the deed.
 */
export function beliefWords(
  {
    proposition,
    plan,
    deed,
    confidence,
  }: {
    readonly proposition: Readonly<Record<"subject" | "relation" | "object", string>>;
    readonly deed?: BelievedDeed;
    readonly plan?: BeliefRevisedPayload["plan"];
    readonly confidence: number;
  },
  nameOf: (id: string) => string = (id) => id,
  form: "record" | "speech" = "record",
): string {
  const { subject, relation, object } = proposition;
  if (plan)
    return `${nameOf(plan.tellerId)} told me ${plan.who} would ${plan.what} at ${nameOf(plan.placeId)} at ${plan.at} (${plan.status})`;
  return deed !== undefined && isDeedKind(relation)
    ? deedWords(relation, deed, confidence, nameOf, form)
    : `${nameOf(subject)} ${relation} ${nameOf(object)}`;
}

export type BeliefFacts = Pick<
  BeliefRevisedPayload,
  "proposition" | "confidence" | "status" | "deed"
>;
export type EpisodeFacts = { participants: readonly string[]; spaceId: string };

export function guestLabel(personaId: string) {
  const guest = /^persona-guest-([0-9a-f]{6})/u.exec(personaId)?.[1];
  return guest && `Guest ${guest}`;
}

export function recalledBeliefText(
  belief: BeliefFacts,
  names: ReadonlyMap<string, string>,
  visitors?: ReadonlyMap<string, string>,
): string {
  const { proposition, status, confidence } = belief;
  // The subject identifies a report by hash. Only the plan answer reads the reported words.
  if (proposition.relation === "plan")
    return `I was told about a plan (${status}, confidence ${confidence})`;
  const words = beliefWords(
    {
      confidence,
      ...(belief.deed && { deed: belief.deed }),
      proposition: { ...proposition, relation: proposition.relation.replace(/[._-]+/gu, " ") },
    },
    (id) => names.get(id) ?? visitors?.get(id) ?? guestLabel(id) ?? id,
    "speech",
  );
  return `I believe ${words} (${status}, confidence ${confidence})`;
}

/** What the episode itself records, even without a linked perception. */
export function episodeWords(
  type: string,
  facts: EpisodeFacts,
  named: (id: string) => string,
): string {
  const people = facts.participants.map(named);
  const where = facts.spaceId ? ` in ${named(facts.spaceId)}` : "";
  if (type === "social.told" || type === "social.taught")
    return `There was a conversation${people.length ? " involving " + people.join(", ") : ""}${where}`;
  if (type === "resource.consumed" && people.length === 2)
    return `${people[0]} used some of ${people[1]}${where}`;
  return people.length
    ? `Something happened involving ${people.join(", ")}${where}`
    : "I could not make out the details";
}
