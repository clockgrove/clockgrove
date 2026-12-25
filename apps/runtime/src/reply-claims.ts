import type { MemorySource, PromptMemory } from "@clockgrove/application";
import { knownWords, type ReplySource } from "@clockgrove/contracts";

/**
 * What a model-phrased reply may say about the world (`docs/protocols/answer-grounding.md`). The
 * model words a claim and points at the record it rests on; the record alone says how the actor
 * knows it. A claim that points at none, or says what its record does not, is not sent.
 *
 * The screen reads English words, so it cannot know a paraphrase from an invention: it lets through
 * what names something its record names, and leaves out whatever else reads as a claim.
 */

/** One thing the actor perceives this turn, as its scene lists it. */
export interface PerceivedThing {
  readonly objectId: string;
  readonly label: string;
}

/** One recorded thing the actor can say, under the key its model names it by. */
export interface SayableRecord extends MemorySource {
  readonly key: string;
  readonly text: string;
  readonly words: string;
}

export interface SayableInputs {
  readonly memories: readonly PromptMemory[];
  readonly said: readonly ReplySource[];
  readonly scene:
    | {
        readonly revision: string;
        readonly digest: string;
        readonly things: readonly PerceivedThing[];
      }
    | undefined;
  readonly spaceId: string;
  /** Who is talking to the actor. */
  readonly personaId: string;
  readonly toolCalls: readonly {
    readonly callId: string;
    readonly capability: string;
    readonly text: string;
  }[];
}

const SEEN_WORDS = "I can see it now";

/** A memory's source in words, naming its teller as the visitor talking or as the pack calls them. */
export function memoryWords(memory: MemorySource, personaId: string): string {
  return knownWords(memory, (id) =>
    memory.record.kind === "source"
      ? "what I was given to read"
      : id === personaId
        ? "you"
        : (memory.names?.[id] ?? (/^persona\b/u.test(id) ? "a visitor" : id)),
  );
}

/** Every recorded thing the actor can say this turn. */
export function sayableRecords(inputs: SayableInputs): readonly SayableRecord[] {
  const { memories, said, scene, spaceId, personaId, toolCalls } = inputs;
  const revision = Number(scene?.revision ?? 0);
  const seen = (key: string, id: string, text: string): SayableRecord => ({
    key,
    text,
    words: SEEN_WORDS,
    how: { way: "saw" },
    record: { kind: "scene", id, revision },
  });
  return [
    ...memories.map(({ names: _names, ...memory }, index) => ({
      ...memory,
      words: memoryWords(memories[index]!, personaId),
    })),
    ...said.map(({ claim, ...source }, index) => ({
      ...source,
      key: `s${index + 1}`,
      text: claim,
    })),
    ...(scene === undefined
      ? []
      : [
          seen("scene", spaceId, scene.digest),
          ...scene.things.map(({ objectId, label }) =>
            seen(
              objectId,
              objectId,
              // The thing's own line, with what the actor perceives it holding.
              scene.digest.split("\n").find((line) => line.startsWith(`- ${objectId}: `)) ??
                `${objectId} ${label}`,
            ),
          ),
        ]),
    ...toolCalls.map(
      ({ callId, capability, text }): SayableRecord => ({
        key: `[tool:${callId}]`,
        text,
        words: `${capability} told me`,
        how: { way: "told", tellerId: capability },
        record: { kind: "tool", id: callId, revision: 0 },
      }),
    ),
  ];
}

const sentencesOf = (text: string) =>
  text.split(/(?<=[.!?…]["'”’)]?)\s+|\n+/u).filter((sentence) => /\S/u.test(sentence));
const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[‘’]/gu, "'")
    .match(/[\p{L}\p{N}]+(?:'\p{L}+)?/gu) ?? [];

const PAST =
  "was|were|did|had|took|taken|stole|stolen|gave|given|came|went|gone|left|told|said|broke|broken|hid|hidden|put|kept|brought|bought|sold|found|lost|made|ate|drank|held|ran|fell|died|hit|sent|threw|met|got|built|burned|burnt|wrote|written|tore|torn|shot|slept|stood|sat|\\p{L}{2,}ed";
const FINITE = `is|are|has|have|does|do|will|isn't|aren't|hasn't|wasn't|weren't|\\p{L}+'s|\\p{L}+'re|${PAST}`;
const finite = new RegExp(`(?:^|[^\\p{L}'])(?:${FINITE})(?![\\p{L}'])`, "iu");
/** `I saw`, `I have heard`, `I think`: the speaker's own account of the world. */
const ACCOUNT =
  /\bI(?:'ve| have|'d| had| also| only| just| once| never| still| certainly| really)* (?:saw|seen|see|heard|hear|smelled|smelt|smell|touched|felt|noticed|know|knew|known|think|thought|believe|believed|suspect|guess|guessed|reckon|suppose|remember|remembered|recall|learned|learnt|witnessed|watched|found|met|am sure|am certain|was told|was there|gather|understand)\b/iu;
const SURE = /\bI'm (?:quite |very |fairly )?(?:sure|certain)\b/iu;
/** Saying that one does not know claims nothing. */
const UNKNOWING =
  /\bI\b(?:'\p{L}+)?(?: \p{L}+)? ?(?:(?:don't|do not|didn't|did not|can't|cannot|can not|couldn't|could not|won't|will not|wouldn't|would not|not|never) (?:\p{L}+ )?(?:know|knew|remember|recall|say|tell|sure|certain|heard of)\b|(?:know|knew|remember|recall|heard|seen|saw) (?:nothing|no more|little)\b)/iu;
const DEED =
  /\bI(?:'ve| have| had)? (?:took|taken|stole|stolen|broke|broken|hid|hidden|sold|gave|lost|killed|opened|closed)\b/iu;
/** Remarks on the talk itself: `That is kind`, `This conversation is private`. */
const REMARK =
  /^(?:(?:oh|ah|well|yes|no),? )?(?:that|this|it)(?:'s| is| was| sounds| seems| would| conversation| chat)\b/iu;
const THIRD =
  /\b(?:he|she|they|someone|somebody|nobody|everyone|everybody|no one|there)(?:'s|'re|'d|'ve)?\b/iu;
const SPEAKERS = /\b(?:I|I'\p{L}+|me|my|mine|we|we'\p{L}+|us|our|you|you'\p{L}+|your|yours)\b/iu;
const YOU_DID = new RegExp(`\\byou(?:'ve| have| had)? (?:${PAST})(?![\\p{L}'])`, "iu");
const NEGATED = /\b(?:not|never|no|none|nobody|nothing|cannot|\p{L}+n't)\b/iu;
const ASSENT =
  /^(?:yes|yeah|aye|no|nope|nay|indeed|true|correct|right|exactly|certainly|of course|so i hear)\b/iu;
const ASKS_OF_THE_WORLD =
  /(?:^|[.!?,] )(?:did|was|were|is|are|has|have|does|do|had)n?'?t? (?!you\b(?! (?:\p{L}+ )?(?:see|saw|seen|hear|heard|know|think|notice|noticed|believe|remember|smell|touch)))/iu;

const mentions = (text: string, name: string) =>
  name !== "" && ` ${wordsOf(text).join(" ")} `.includes(` ${wordsOf(name).join(" ")} `);

/** A capital opening a remark, as in `Well, good day`, names nobody. */
const calls = (text: string, name: string) =>
  [...text.matchAll(/\p{Lu}[\p{L}\p{N}]*/gu)].some(
    ({ 0: word, index }) =>
      word === name && (index > 0 || !text.slice(index + word.length).startsWith(",")),
  );

/** The names in a sentence that a record or the scene gives a person or thing, whole or in part. */
function namesIn(
  sentence: string,
  things: readonly PerceivedThing[],
  records: readonly SayableRecord[],
): string[] {
  const ids = [
    ...things.map(({ objectId }) => objectId),
    ...records.flatMap(
      ({ text }) => text.match(/(?<![\p{L}\p{N}])[\p{L}\p{N}]+(?:[-_:.][\p{L}\p{N}]+)+/gu) ?? [],
    ),
  ];
  const labels = things.map(({ label }) => label);
  // `Wren` for `Wren Holloway`, or for `wick.wren` where no label is known.
  const short = [
    ...labels.flatMap((label) => label.match(/\p{Lu}[\p{L}\p{N}]{2,}/gu) ?? []),
    ...ids.flatMap((id) => {
      const last = /(?<!\p{L})\p{L}{3,}$/u.exec(id)?.[0];
      return last === undefined ? [] : [last[0]!.toUpperCase() + last.slice(1)];
    }),
  ];
  return [
    ...[...ids, ...labels].filter((name) => mentions(sentence, name)),
    ...short.filter((name) => calls(sentence, name)),
  ];
}

/** Whether an unsourced sentence reads as saying something about the world. */
function claims(sentence: string, names: readonly string[]): boolean {
  if (/\?["'”’)]?$/u.test(sentence.trim())) return false;
  if (UNKNOWING.test(sentence)) {
    // `I don't know, but Wren had it`: what follows still claims.
    const turn = /\b(?:but|though|although|only|except)\b|;|:| - |—/iu.exec(sentence);
    const rest = turn === null ? "" : sentence.slice(turn.index + turn[0].length);
    return rest !== "" && claims(rest, names);
  }
  if (
    DEED.test(sentence) ||
    ACCOUNT.test(sentence) ||
    SURE.test(sentence) ||
    YOU_DID.test(sentence)
  )
    return true;
  if (names.length > 0) return finite.test(sentence) || !SPEAKERS.test(sentence);
  if (THIRD.test(sentence)) return finite.test(sentence);
  return finite.test(sentence) && !SPEAKERS.test(sentence) && !REMARK.test(sentence);
}

const COMMON = new Set(
  "the and was were are has have had but for not with that this from they them their she her his him who what when where which there here you your out into upon over about told saw heard seen one some someone took".split(
    " ",
  ),
);
const alike = (left: string, right: string) =>
  left === right || (left.length > 3 && right.length > 3 && left.slice(0, 4) === right.slice(0, 4));

/** Whether a claim says only what its record holds, as far as its words show. */
function rests(
  claim: string,
  record: SayableRecord,
  things: readonly PerceivedThing[],
  records: readonly SayableRecord[],
): boolean {
  const { how, parts = [] } = record;
  // What the record names by ID is also named by its label.
  const labels = things.flatMap(({ objectId, label }) =>
    mentions(record.text, objectId) ? [label] : [],
  );
  const held = wordsOf([record.text, ...labels, record.words].join(" "));
  const known = (name: string) => wordsOf(name).every((word) => held.includes(word));
  if (!namesIn(claim, things, records).every(known)) return false;
  // A capital inside a sentence is a name.
  const capitals = claim.match(/(?<=[\p{L}\p{N},;:] )\p{Lu}[\p{L}'’-]*/gu) ?? [];
  if (!capitals.filter((word) => !/^I(?:['’]|$)/u.test(word)).every(known)) return false;
  if (NEGATED.test(claim) && !NEGATED.test(record.text)) return false;
  const ways = [how, ...parts.map((part) => part.how)].map(({ way }) => way);
  const says = (words: RegExp, ...of: readonly string[]) =>
    !words.test(claim) || ways.some((way) => of.includes(way));
  if (
    !says(/\bI(?:'ve| have)? (?:saw|seen|see|watched|witnessed)\b/iu, "saw") ||
    !says(/\bI(?:'ve| have)? hear?d?\b/iu, "heard", "told") ||
    !says(/\bI(?:'ve| have)? (?:smell|smelled|smelt)\b/iu, "smelled") ||
    !says(/\bI(?:'ve| have)? (?:touched|felt)\b/iu, "touched") ||
    !says(/\btold me\b/iu, "told")
  )
    return false;
  return wordsOf(claim).some(
    (word) => word.length > 2 && !COMMON.has(word) && held.some((other) => alike(word, other)),
  );
}

export interface ModelReply {
  readonly reply: string;
  readonly claims?:
    | readonly { readonly says: string; readonly source: string }[]
    | null
    | undefined;
}

/** What one reply is read against. */
export interface ReplyContext {
  /** What the actor was asked. */
  readonly input: string;
  readonly actorId: string;
  readonly things: readonly PerceivedThing[];
  readonly records: readonly SayableRecord[];
}

export const NOTHING_KNOWN = "I don't know.";

/**
 * The words sent for a model's reply, and how the actor knows each thing they say of the world. The
 * reply's own sentences go first, without any that makes a claim; then each claim with its source.
 */
export function sourcedReply(
  answer: ModelReply,
  { input, actorId, things, records }: ReplyContext,
): { readonly text: string; readonly sources?: readonly ReplySource[] } {
  const byKey = new Map(records.map((record) => [record.key, record]));
  // Its own name is its own to say.
  const own = things.filter(({ objectId }) => objectId === actorId);
  const others = (sentence: string) => {
    const self = namesIn(sentence, own.length > 0 ? own : [{ objectId: actorId, label: "" }], []);
    return namesIn(sentence, things, records).filter((name) => !self.includes(name));
  };
  const sources: ReplySource[] = [];
  const admit = (says: string, source: string): boolean => {
    const record = byKey.get(source.trim());
    const claim = says.trim().replace(/(?<![.!…])$/u, ".");
    if (record === undefined || /\?/u.test(says) || !rests(claim, record, things, records))
      return false;
    if (sources.some((other) => other.claim === claim)) return true;
    const { how, parts, record: held, words } = record;
    sources.push({ claim, words, how, ...(parts && { parts }), record: held });
    return true;
  };
  const kept: string[] = [];
  for (const sentence of sentencesOf(answer.reply)) {
    // A sentence that cites a recorded tool result names its source itself.
    const cited = /\[tool:[^[\]\r\n]*\]/u.exec(sentence)?.[0];
    if (cited !== undefined && byKey.has(cited)) {
      const { how, record, words } = byKey.get(cited)!;
      sources.push({ claim: sentence.trim(), words, how, record });
      kept.push(sentence.trim());
    } else if (!claims(sentence, others(sentence))) kept.push(sentence.trim());
  }
  const cites = sources.length;
  for (const { says, source } of answer.claims ?? []) admit(says, source);
  // An unsourced "Yes." to a question about the world is a claim too.
  const spoken =
    sources.length === 0 && ASKS_OF_THE_WORLD.test(input)
      ? kept.filter((sentence) => !ASSENT.test(sentence))
      : kept;
  const text = [
    ...spoken,
    ...sources.slice(cites).flatMap(({ claim, words }) => [claim, `${words}.`]),
  ].join(" ");
  return {
    text: text === "" ? NOTHING_KNOWN : text,
    ...(sources.length > 0 && { sources }),
  };
}
