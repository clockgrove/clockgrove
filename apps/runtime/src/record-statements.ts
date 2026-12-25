import type { MemorySource } from "@clockgrove/application";
import { DEED_HEIGHTS, sentencesOf, wordsOf } from "@clockgrove/contracts";
import { QUOTED_WORDS_MARKER } from "@clockgrove/persistence";

/**
 * What each record an actor can cite says, word by word, so that a claim is sent only when it says
 * the same: who did what to what, in the record's order, and nothing the record does not hold.
 */

/** One place in a statement, and the words that can stand there. */
interface Part {
  readonly words: ReadonlySet<string>;
  /** Several of its words can stand there: `Mara Venn`. */
  readonly named?: true;
  readonly optional?: true;
}
export type Statement = readonly Part[];

/** Who and what a record's IDs name, and who is talking. */
export interface Naming {
  readonly actorId: string;
  /** Who is talking to the actor. */
  readonly personaId: string;
  readonly labels: ReadonlyMap<string, string>;
}

const ARTICLES = new Set(["a", "an", "the"]);
const SOMEONE = ["someone", "somebody", "something"];
const word = (...words: readonly string[]): Part => ({ words: new Set(words) });
const maybe = (part: Part): Part => ({ ...part, optional: true });
const isId = (token: string, { labels }: Naming) =>
  /^\p{L}[^.:]*[.:][\p{L}\p{N}]|^persona\b/u.test(token) || labels.has(token);
const tokensOf = (text: string): string[] =>
  text
    .replace(/[‘’]/gu, "'")
    .replace(/(?<![\p{L}\p{N}])-(?=\d)/gu, "minus ")
    .match(/[\p{L}\p{N}]+(?:[-_:.][\p{L}\p{N}]+)*(?:'\p{L}+)?/gu) ?? [];

/** Whoever or whatever an ID names, by any name the actor has for it. */
function named(id: string, naming: Naming): Part {
  const last = id.split(/[.:]/u).at(-1)!;
  return {
    named: true,
    words: new Set([
      ...SOMEONE,
      id.toLowerCase(),
      ...(/^persona\b/u.test(id) ? ["visitor"] : wordsOf(last)),
      ...wordsOf(naming.labels.get(id) ?? ""),
      ...(id === naming.personaId ? ["you"] : []),
      ...(id === naming.actorId ? ["i", "me"] : []),
    ]),
  };
}

/** Whose words a text is in, which says who its `I` and `you` are. */
type Voice = "own" | "scene" | "visitor" | "other";
const TURNED: Readonly<Record<Exclude<Voice, "own">, ReadonlyMap<string, readonly string[]>>> = {
  scene: new Map([
    ["you", ["i", "me"]],
    ["your", ["my"]],
    ["yours", ["mine"]],
    ["are", ["are", "am"]],
  ]),
  visitor: new Map([
    ["i", ["you"]],
    ["me", ["you"]],
    ["my", ["your"]],
    ["mine", ["yours"]],
    ["myself", ["yourself"]],
    ["i'm", ["you're"]],
    ["i've", ["you've"]],
    ["i'd", ["you'd"]],
    ["i'll", ["you'll"]],
    ["am", ["are"]],
    ["was", ["was", "were"]],
    ["you", ["i", "me"]],
    ["your", ["my"]],
    ["yours", ["mine"]],
    ["are", ["are", "am"]],
    ["were", ["were", "was"]],
  ]),
  other: new Map(),
};
/** Words that mean someone else when another says them, and whom, no record tells. */
const SPEAKER = /^(?:i|me|my|mine|myself|we|us|our|ours|you|your|yours|yourself)(?:'\p{L}+)?$/u;

/** One sentence as it was said, to be said whole; none for a question or for words of an unknown `I`. */
function literal(sentence: string, voice: Voice, naming: Naming): Statement[] {
  if (/\?["'”’)]?$/u.test(sentence)) return [];
  const parts: Part[] = [];
  for (const token of tokensOf(sentence)) {
    if (isId(token, naming)) {
      parts.push(named(token, naming));
      continue;
    }
    for (const said of wordsOf(token)) {
      if (ARTICLES.has(said)) continue;
      const turned = voice === "own" ? undefined : TURNED[voice].get(said);
      if (turned === undefined && voice !== "own" && SPEAKER.test(said)) return [];
      parts.push(word(...(turned ?? [said])));
    }
  }
  return parts.length === 0 ? [] : [parts];
}
const literals = (text: string, voice: Voice, naming: Naming) =>
  sentencesOf(text).flatMap((sentence) => literal(sentence, voice, naming));

/** Whether a sentence says what a statement does, and all that it must. */
function says(sentence: readonly string[], statement: Statement): boolean {
  let at = 0;
  let met = false;
  for (const said of sentence) {
    for (;;) {
      const part = statement[at];
      if (part === undefined) return false;
      if (part.words.has(said)) {
        if (part.named) met = true;
        else at += 1;
        break;
      }
      if (!met && !part.optional) return false;
      at += 1;
      met = false;
    }
  }
  return sentence.length > 0 && statement.slice(met ? at + 1 : at).every((part) => part.optional);
}

/** Whether each sentence of a claim is one of `statements`. */
export function stated(claim: string, statements: readonly Statement[], naming: Naming): boolean {
  const sentences = sentencesOf(claim);
  return (
    sentences.length > 0 &&
    sentences.every((sentence) => {
      const words = tokensOf(sentence)
        .flatMap((token) => (isId(token, naming) ? [token.toLowerCase()] : wordsOf(token)))
        .filter((said) => !ARTICLES.has(said));
      return !sentence.includes("?") && statements.some((statement) => says(words, statement));
    })
  );
}

const PLACED = new Set(["of", "to", "in", "toward"]);

/** `belief wick.wren took wick.bell of wick.mara told by persona:ash (active, confidence 6000)`. */
function beliefStatements(text: string, naming: Naming): Statement[] {
  const status = text.lastIndexOf(" (");
  // What it no longer believes is not its to say.
  if (!/^ \((?:active|weakened|consolidated), confidence \d+\)$/u.test(text.slice(status)))
    return [];
  // How it knows each part is its source, not what it says.
  const tokens = text.slice("belief ".length, status).split("; ", 1)[0]!.split(" ");
  if (tokens.at(-3) === "told" && tokens.at(-2) === "by") tokens.splice(-3);
  else if (["seen", "heard", "trace"].includes(tokens.at(-1)!)) tokens.pop();
  const parts: Part[] = [];
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at]!;
    const next = tokens[at + 1];
    if (isId(token, naming)) parts.push(named(token, naming));
    else if (SOMEONE.includes(token)) parts.push(word(...SOMEONE));
    else if (at > 1 && PLACED.has(token) && next !== undefined && tokens[at - 1] !== "some") {
      parts.push(maybe(word(token)), maybe(named(next, naming)));
      at += 1;
    } else if (at === 1 && (DEED_HEIGHTS as readonly string[]).includes(token))
      parts.push(maybe(word(token)));
    else
      for (const said of wordsOf(token)) parts.push(said === "at" ? word("at", "in") : word(said));
  }
  return [parts];
}

/** `episode resource.consumed fixture.keeper fixture.dish in fixture.hall. I heard …`. */
function episodeStatements(text: string, source: MemorySource, naming: Naming): Statement[] {
  const [, type = "", ...tokens] = text.split(" ");
  const placed = tokens.indexOf("in");
  if (placed === -1) return [];
  const place = tokens[placed + 1] ?? "";
  const who = tokens.slice(0, placed).filter((token) => token !== "");
  const at = place.endsWith(".") ? place.slice(0, -1) : place;
  const dot = type.lastIndexOf(".");
  const done = type.slice(dot + 1);
  const root = type.slice(0, Math.max(dot, 0)).replace(/ment$/u, "");
  // `movement.completed` is that it moved.
  const deed =
    done === "completed"
      ? [word(`${root}${root.endsWith("e") ? "d" : "ed"}`)]
      : wordsOf(done).map((said) => word(said));
  const unknown = source.how.way !== "guessed" && source.how.unknownWho === true;
  const doer = unknown ? undefined : who[0];
  const others = unknown ? who : who.slice(1);
  const statements: Statement[] =
    deed.length === 0
      ? []
      : [
          [
            doer === undefined ? word(...SOMEONE) : named(doer, naming),
            ...deed,
            ...others.map((id) => maybe(named(id, naming))),
            maybe(word("in")),
            maybe(named(at, naming)),
          ],
        ];
  if (!place.endsWith(".")) return statements;
  const told = tokens.slice(placed + 2).join(" ");
  const quoted = told.indexOf(QUOTED_WORDS_MARKER);
  if (quoted !== -1) {
    const { how } = source;
    const voice = how.way === "told" && how.tellerId === naming.personaId ? "visitor" : "other";
    const words: unknown = JSON.parse(told.slice(quoted + QUOTED_WORDS_MARKER.length));
    return [...statements, ...literals(String(words), voice, naming)];
  }
  for (const opening of [
    "A game here ended: ",
    "I saw: ",
    "I heard: ",
    "I perceived it only unclearly and caught no words: ",
  ])
    if (told.startsWith(opening))
      return [...statements, ...literals(told.slice(opening.length), "other", naming)];
  statements.push(...literals(told, "own", naming));
  // `I heard someone singing, faintly, and could not tell who` is that someone was singing.
  const sound = /^I heard (?:visitor )?(\S+) (.+)$/u.exec(told);
  if (sound !== null) {
    let doing = sound[2]!;
    for (const end of [", faintly, and could not tell who", " and did not see who", " toward me"])
      if (doing.endsWith(end)) doing = doing.slice(0, -end.length);
    statements.push([
      sound[1] === "someone" ? word(...SOMEONE) : named(sound[1]!, naming),
      maybe(word("was", "were")),
      ...literals(doing, "own", naming).flat(),
    ]);
  }
  return statements;
}

/** What a belief, an episode, a given source or something said before says. */
export function memoryStatements(text: string, source: MemorySource, naming: Naming): Statement[] {
  if (text.startsWith("belief ")) return beliefStatements(text, naming);
  if (text.startsWith("episode ")) return episodeStatements(text, source, naming);
  return literals(text, source.record.kind === "source" ? "other" : "own", naming);
}

const VISITOR = "the visitor speaking to you";

/** What one line of a scene says of what the actor perceives. */
export function sceneStatements(line: string, naming: Naming): Statement[] {
  const rain = /, rain intensity (\d+):$/u.exec(line);
  if (rain !== null)
    return rain[1] === "0"
      ? [[word("it"), word("is"), word("not"), word("raining")]]
      : [[word("it"), word("is"), word("raining")]];
  // What it hears is not in sight, which is all that a scene's source says.
  if (line.startsWith("You heard ")) return [];
  const listed = /^- (\S+): /u.exec(line);
  if (listed === null)
    return sentencesOf(line).flatMap((sentence) => {
      const at = sentence.toLowerCase().indexOf(VISITOR);
      if (at === -1) return literal(sentence, "scene", naming);
      const before = literal(sentence.slice(0, at), "scene", naming).flat();
      const after = literal(sentence.slice(at + VISITOR.length), "scene", naming).flat();
      return [[...before, word("you"), ...after]];
    });
  const id = listed[1]!;
  const rest = line.slice(listed[0].length + (naming.labels.get(id)?.length ?? 0));
  const more = rest.slice(rest.indexOf(")") + 1).replace(/^, /u, "");
  // An animal's own name follows it; an amount is in small letters.
  const own = /^\p{Lu}/u.test(more) ? wordsOf(more) : [];
  const it = named(id, naming);
  const thing: Part = { ...it, words: new Set([...it.words, ...own]) };
  const holds =
    own.length > 0 ? "" : more.replace(" (offerable)", "").replace(/^(?:holds|exactly) /u, "");
  return [
    [thing, word("is"), word("here")],
    [word("there"), word("is"), thing, maybe(word("here"))],
    [word("i"), maybe(word("can")), word("see"), thing],
    ...(holds === ""
      ? []
      : [[thing, word("holds", "has"), ...literal(holds, "other", naming).flat()]]),
  ];
}

/** What a recorded tool result says: its sentences, each field of its data, and what became of it. */
export function toolStatements(
  { capability, text, status }: { capability: string; text: string; status?: string },
  naming: Naming,
): Statement[] {
  const statements: Statement[] = [];
  // A value is said with every name it is held under: without them it may be another's.
  const read = (value: unknown, key = ""): void => {
    if (Array.isArray(value)) for (const item of value) read(item, key);
    else if (typeof value === "object" && value !== null)
      for (const [name, item] of Object.entries(value)) read(item, `${key} ${name}`);
    else if (value !== null) {
      const held = String(value);
      if (typeof value === "string" && held.trim().includes(" "))
        statements.push(...literals(held, "other", naming));
      const field = literal(key, "other", naming).flat();
      const [given] = literal(held, "other", naming);
      if (field.length > 0 && given !== undefined)
        statements.push([...field, maybe(word("is", "are")), ...given]);
    }
  };
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // It is words, not data.
  }
  read(data);
  if (status !== undefined) {
    const call = named(capability, naming);
    const it = new Set([...call.words, "it", "lookup", "search", "tool", "call", "result"]);
    statements.push([
      { named: true, words: it },
      maybe(word("was", "is", "has")),
      word(status.toLowerCase()),
    ]);
  }
  return statements;
}
