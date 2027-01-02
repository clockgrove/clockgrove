import {
  array,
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
 * How a character knows what it says (`docs/protocols/answer-grounding.md`): the data that travels
 * beside a reply, and the words that say it aloud. `how-known.ts` reads it from recorded cognition.
 */
export const SENSED_WAYS = ["saw", "heard", "touched", "smelled"] as const;
export type SensedWay = (typeof SENSED_WAYS)[number];

export interface Sensed {
  readonly way: SensedWay;
  /** It could not tell who was behind it. */
  readonly unknownWho?: true;
}

export interface Told {
  readonly way: "told";
  /** The stable ID of who, or of the tool or given source, that told it. */
  readonly tellerId: string;
  /** The teller did not say who was behind it. */
  readonly unknownWho?: true;
}

/** One thing a guess rests on, and how the character knows that, when its records say. */
export interface GuessGround {
  readonly text: string;
  readonly how?: Sensed | Told;
}

export interface Guessed {
  readonly way: "guessed";
  readonly from: readonly GuessGround[];
  readonly unknownWho?: true;
}

export type HowKnown = Sensed | Told | Guessed;

/** The facts of a deed a character can know otherwise than it knows of the deed. */
export const KNOWN_PARTS = ["who", "what", "whose", "where", "sound"] as const;
export type KnownPart = (typeof KNOWN_PARTS)[number];

/** Nonverbal effects only. A bearing must never carry an exit label or a room id. */
export const SOUND_EFFECTS = [
  "singing",
  "humming",
  "whistling",
  "calling out",
  "knocking",
  "clapping",
  "making a noise",
  "forced",
  "broke",
  "shoved",
] as const;
const bearings = [
  "north",
  "south",
  "east",
  "west",
  "northwest",
  "northeast",
  "southwest",
  "southeast",
  "up",
  "down",
  "n",
  "s",
  "e",
  "w",
  "ne",
  "nw",
  "se",
  "sw",
  "above",
  "below",
] as const;
export function soundBearing(exit?: string) {
  return bearings.find((b) => b === exit?.trim().toLowerCase());
}

export interface SoundCue {
  readonly effect: (typeof SOUND_EFFECTS)[number];
  readonly lengthMs: number;
  readonly distance: number;
  readonly bearing?: (typeof bearings)[number];
}
export interface SoundMemory extends SoundCue {
  readonly witness: string;
}

export function decodeSoundCue(value: unknown, path: string): SoundCue {
  const v = record(value, path);
  exactKeys(v, ["effect", "lengthMs", "distance"], ["bearing"], path);
  return freeze({
    effect: literal(v.effect, SOUND_EFFECTS, path),
    lengthMs: nonNegativeInteger(v.lengthMs, path),
    distance: nonNegativeInteger(v.distance, path),
    ...(v.bearing === undefined ? {} : { bearing: literal(v.bearing, bearings, path) }),
  });
}

export function decodeSoundMemory(value: unknown, path: string): SoundMemory {
  const { witness, ...cue } = record(value, path);
  return freeze({ witness: string(witness, path), ...decodeSoundCue(cue, path) });
}

export interface KnownFrom {
  readonly memory?: SoundMemory;
  readonly how: HowKnown;
  readonly parts?: readonly { readonly part: KnownPart; readonly how: HowKnown }[];
}

/**
 * What holds the source: a `belief` revision or an `episode` of the character's own; what it
 * perceives of an object at a world `revision` (`scene`); a `source` it was given; a recorded
 * `tool` result; or the `script` its pack's author wrote for it.
 */
export const KNOWN_RECORDS = ["belief", "episode", "scene", "source", "tool", "script"] as const;
export interface KnownRecord {
  readonly kind: (typeof KNOWN_RECORDS)[number];
  readonly id: string;
  readonly revision: number;
}

/** One thing a reply says about the world, and how its speaker knows it. */
export interface ReplySource extends KnownFrom {
  /** What is said, as the reply says it. */
  readonly claim: string;
  /** The source in the speaker's words, available when asked. */
  readonly words: string;
  readonly record: KnownRecord;
}

function decodeHow(value: unknown, path: string): HowKnown {
  const input = record(value, path);
  const way = literal(input.way, [...SENSED_WAYS, "told", "guessed"] as const, `${path}.way`);
  exactKeys(
    input,
    way === "told" ? ["way", "tellerId"] : way === "guessed" ? ["way", "from"] : ["way"],
    ["unknownWho"],
    path,
  );
  if (input.unknownWho !== undefined && input.unknownWho !== true)
    throw new ContractDecodeError(`${path}.unknownWho`, "expected true");
  const who = input.unknownWho === true ? ({ unknownWho: true } as const) : {};
  if (way === "told")
    return freeze({ way, tellerId: string(input.tellerId, `${path}.tellerId`), ...who });
  if (way !== "guessed") return freeze({ way, ...who });
  const from = array(input.from, `${path}.from`, (item, at): GuessGround => {
    const ground = record(item, at);
    exactKeys(ground, ["text"], ["how"], at);
    const how = optional(ground, "how", decodeHow, at);
    if (how?.way === "guessed")
      throw new ContractDecodeError(`${at}.how`, "a guess rests on what is known");
    return freeze({ text: string(ground.text, `${at}.text`), ...(how && { how }) });
  });
  if (from.length === 0) throw new ContractDecodeError(`${path}.from`, "expected a ground");
  return freeze({ way, from: freeze(from), ...who });
}

function decodeReplySource(value: unknown, path: string): ReplySource {
  const input = record(value, path);
  exactKeys(input, ["claim", "words", "how", "record"], ["parts", "memory"], path);
  const how = decodeHow(input.how, `${path}.how`);
  const held = record(input.record, `${path}.record`);
  if (
    input.memory !== undefined &&
    (how.way !== "heard" || (held.kind !== "belief" && held.kind !== "episode"))
  )
    throw new ContractDecodeError(path, "expected a heard memory");
  exactKeys(held, ["kind", "id", "revision"], [], `${path}.record`);
  const parts = optional(
    input,
    "parts",
    (value, at) =>
      freeze(
        array(value, at, (item, itemPath) => {
          const part = record(item, itemPath);
          exactKeys(part, ["part", "how"], [], itemPath);
          return freeze({
            part: literal(part.part, KNOWN_PARTS, `${itemPath}.part`),
            how: decodeHow(part.how, `${itemPath}.how`),
          });
        }),
      ),
    path,
  );
  return freeze({
    ...(input.memory === undefined ? {} : { memory: decodeSoundMemory(input.memory, path) }),
    claim: string(input.claim, `${path}.claim`),
    words: string(input.words, `${path}.words`),
    how,
    ...(parts === undefined ? {} : { parts }),
    record: freeze({
      kind: literal(held.kind, KNOWN_RECORDS, `${path}.record.kind`),
      id: string(held.id, `${path}.record.id`),
      revision: nonNegativeInteger(held.revision, `${path}.record.revision`),
    }),
  });
}

/** Decodes a reply's sources: at least one, since a reply that says nothing of the world has none. */
export function decodeReplySources(value: unknown, path = "sources"): readonly ReplySource[] {
  const sources = array(value, path, decodeReplySource);
  if (sources.length === 0) throw new ContractDecodeError(path, "expected a source");
  return freeze(sources);
}

/** A source as it was given aloud: it names no teller the speaker's words do not. */
export interface SpokenSource {
  /** What was said. */
  readonly claim: string;
  /** How the speaker said they knew: `Bettany Crake told me`. */
  readonly words: string;
  readonly way: HowKnown["way"];
}

/** A source as it is journaled with the line that finishes saying it. */
export interface JournaledSource extends SpokenSource {
  /** The events of the earlier lines that said the rest of it: only who heard those too heard it whole. */
  readonly saidIn?: readonly string[];
  /** Beside `saidIn`: this line said the last of the claim, and those did not say all of it. */
  readonly endsClaim?: true;
}

export function decodeSpokenSource(value: unknown, path = "source"): SpokenSource {
  const input = record(value, path);
  exactKeys(input, ["claim", "words", "way"], [], path);
  return freeze({
    claim: string(input.claim, `${path}.claim`),
    words: string(input.words, `${path}.words`),
    way: literal(input.way, [...SENSED_WAYS, "told", "guessed"] as const, `${path}.way`),
  });
}

/** Decodes the sources journaled with a line: at least one, since a line that gave none has none. */
export function decodeJournaledSources(
  value: unknown,
  path = "sources",
): readonly JournaledSource[] {
  const sources = array(value, path, (item, at): JournaledSource => {
    const { saidIn, endsClaim, ...spoken } = record(item, at);
    const source = decodeSpokenSource(spoken, at);
    if (endsClaim !== undefined && (endsClaim !== true || saidIn === undefined))
      throw new ContractDecodeError(`${at}.endsClaim`, "expected true, beside saidIn");
    if (saidIn === undefined) return source;
    const lines = array(saidIn, `${at}.saidIn`, string);
    if (lines.length === 0) throw new ContractDecodeError(`${at}.saidIn`, "expected a line");
    return freeze({ ...source, saidIn: freeze(lines), ...(endsClaim && { endsClaim }) });
  });
  if (sources.length === 0) throw new ContractDecodeError(path, "expected a source");
  return freeze(sources);
}

const SENSED_WORDS: Readonly<Record<SensedWay, string>> = {
  saw: "I saw it",
  heard: "I heard it",
  touched: "I touched it",
  smelled: "I smelled it",
};
const PART_WORDS: Readonly<Record<KnownPart, string>> = {
  who: "who it was",
  what: "what it was",
  whose: "whose it was",
  where: "where it was",
  sound: "how it sounded",
};

function howWords(how: HowKnown, nameOf: (id: string) => string): string {
  if (how.way === "told")
    return `${nameOf(how.tellerId)} told me${how.unknownWho ? " and did not say who it was" : ""}`;
  if (how.way === "guessed")
    return `I guessed it from ${how.from
      .map(({ text, how: known }) => (known ? `${text} (${howWords(known, nameOf)})` : text))
      .join("; ")}${how.unknownWho ? " and do not know who it was" : ""}`;
  if (!how.unknownWho) return SENSED_WORDS[how.way];
  return `${SENSED_WORDS[how.way]} and ${how.way === "saw" ? "could not tell" : "did not see"} who it was`;
}

function partWords(part: KnownPart, how: HowKnown, nameOf: (id: string) => string): string {
  const what = PART_WORDS[part];
  if (how.way === "told") return `${nameOf(how.tellerId)} told me ${what}`;
  if (how.way === "guessed")
    return `I guessed ${what} from ${how.from.map(({ text }) => text).join("; ")}`;
  return `I ${how.way} ${what}`;
}

/** The source in the speaker's own words, without a full stop: `I heard it and did not see who it was`. */
export function knownWords({ how, parts }: KnownFrom, nameOf = (id: string) => id): string {
  const said = [
    howWords(how, nameOf),
    ...(parts ?? []).map((known) => partWords(known.part, known.how, nameOf)),
  ].join(", and ");
  return said.replace(/^(?:you|a|an|the) /u, (first) => first[0]!.toUpperCase() + first.slice(1));
}

/** `text` without the run of `marks` it ends in, in one pass however long the run is. */
export function withoutEnd(text: string, marks: string): string {
  let end = text.length;
  while (end > 0 && marks.includes(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

/** "How do you know?" and its usual wordings, asked of what was just said. */
const ASKS_HOW_KNOWN =
  /^(?:(?:and|but|so|oh|wait|really|hm+|ok|okay|well)[,.!?]? )*(?:how (?:do|can|could|would|did) you (?:even |really |actually )?(?:know|find (?:that |this |it )?out|come to know|learn|hear)(?: (?:that|this|it|so|about (?:that|this|it)|all (?:that|this)|for sure|for certain))*|how (?:are|can) you (?:be )?(?:so )?(?:sure|certain)(?: (?:of|about) (?:that|this|it))?|(?:who|what) told you(?: (?:that|this|so|about (?:that|this|it)))?|who (?:says|said)(?: so| that)?|says who|what makes you (?:say|think|believe) (?:that|this|so)|where did you (?:hear|learn|see|get) (?:that|this|it)(?: from)?|did you (?:see|hear) (?:that|this|it)(?: yourself| happen)*)$/u;

export function asksHowKnown(input: string): boolean {
  const asked = withoutEnd(
    input.toLowerCase().replace(/[‘’]/gu, "'").replace(/\s+/gu, " "),
    " ?.!",
  ).trim();
  return ASKS_HOW_KNOWN.test(asked);
}

/** What a character answers when asked how it knows what it last said. */
export function howKnownAnswer(sources: readonly ReplySource[]): string {
  return sources
    .map(({ claim, words, record }) =>
      record.kind === "script" ? `${words}.` : `${withoutEnd(claim, ".!?")}: ${words}.`,
    )
    .join(" ");
}

/** Who gave a character the lines its pack holds for it. */
const AUTHOR = "pack-author";

/** The source of a line its pack's author wrote for a character, whatever the line says: its script. */
export function authoredSources(line: string, actorId: string): readonly ReplySource[] {
  return [
    {
      claim: line,
      words: "I've always known it",
      how: { way: "told", tellerId: AUTHOR },
      record: { kind: "script", id: actorId, revision: 0 },
    },
  ];
}

export function memoryWords(witness: string, cue: SoundCue) {
  return `${witness}’s memory of ${cue.effect}${cue.distance > 0 ? ", faintly" : ""}${cue.bearing ? `, from ${cue.bearing}` : ""}.`;
}

export interface HearingReview {
  readonly actor: string;
  readonly sounds?: readonly (SoundCue & { readonly at: number })[];
}

/** Clip a released hearing to a half-open interval in simulation milliseconds. */
export function hearingWindow(character: HearingReview, from: number, until: number) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || until <= from)
    return null;
  const witness = character.actor;
  const sounds = (character.sounds ?? []).flatMap(({ at, lengthMs, effect, distance, bearing }) => {
    const start = Math.max(at, from);
    const end = Math.min(at + lengthMs, until);
    return end <= start
      ? []
      : [
          {
            at: start - from,
            lengthMs: end - start,
            effect,
            distance,
            ...(bearing && { bearing }),
          },
        ];
  });
  return {
    witness,
    lengthMs: until - from,
    sounds,
    transcript: sounds.map((sound) => ({
      start: sound.at / 1000,
      end: (sound.at + sound.lengthMs) / 1000,
      name: memoryWords(witness, sound),
    })),
  };
}
