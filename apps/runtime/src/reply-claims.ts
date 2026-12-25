import type { MemorySource, PromptMemory } from "@clockgrove/application";
import {
  conversational,
  knownWords,
  type ReplySource,
  sentencesOf,
  withoutEnd,
} from "@clockgrove/contracts";
import {
  memoryStatements,
  type Naming,
  type Statement,
  sceneStatements,
  stated,
  toolStatements,
} from "./record-statements.js";

/**
 * What a model-phrased reply may say about the world (`docs/protocols/answer-grounding.md`). The
 * model words a claim and points at the record it rests on; the record alone says how the actor
 * knows it. A claim that points at none, or says what its record does not, is not sent.
 *
 * No program can tell a paraphrase from an invention, so a claim is sent only when it says what its
 * record does in the record's own words (`record-statements.ts`), and the words beside the claims only
 * when they are known to say nothing of the world (`conversational`).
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
  /** What it says, that a claim resting on it may say. */
  readonly statements: readonly Statement[];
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
  readonly actorId: string;
  /** Who is talking to the actor. */
  readonly personaId: string;
  readonly toolCalls: readonly {
    readonly callId: string;
    readonly capability: string;
    readonly text: string;
    readonly status?: string;
  }[];
}

export function namingOf(
  inputs: Pick<SayableInputs, "actorId" | "personaId"> & {
    readonly things: readonly PerceivedThing[];
  },
): Naming {
  const { actorId, personaId, things } = inputs;
  return {
    actorId,
    personaId,
    labels: new Map(things.map(({ objectId, label }) => [objectId, label])),
  };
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
  const naming = namingOf({ ...inputs, things: scene?.things ?? [] });
  const lines = scene?.digest.split("\n") ?? [];
  const seen = (key: string, id: string, text: string): SayableRecord => ({
    key,
    text,
    statements: text.split("\n").flatMap((line) => sceneStatements(line, naming)),
    words: SEEN_WORDS,
    how: { way: "saw" },
    record: { kind: "scene", id, revision },
  });
  return [
    ...memories.map(({ names: _names, ...memory }, index) => ({
      ...memory,
      words: memoryWords(memories[index]!, personaId),
      statements: memoryStatements(memory.text, memory, naming),
    })),
    ...said.map(({ claim, ...source }, index) => ({
      ...source,
      key: `s${index + 1}`,
      text: claim,
      statements: memoryStatements(claim, source, naming),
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
              lines.find((line) => line.startsWith(`- ${objectId}: `)) ?? `- ${objectId}: ${label}`,
            ),
          ),
        ]),
    ...toolCalls.map(
      ({ callId, capability, text, status }): SayableRecord => ({
        key: `[tool:${callId}]`,
        text,
        statements: toolStatements(
          { capability, text, ...(status !== undefined && { status }) },
          naming,
        ),
        words: `${capability} told me`,
        how: { way: "told", tellerId: capability },
        record: { kind: "tool", id: callId, revision: 0 },
      }),
    ),
  ];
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
  readonly personaId: string;
  readonly things: readonly PerceivedThing[];
  readonly records: readonly SayableRecord[];
}

export const NOTHING_KNOWN = "I don't know.";

const CITATION = /\[tool:[^[\]\r\n]*\]/gu;

/** The sentences of a reply, each with the citations that follow it. */
function citedSentences(reply: string): string[] {
  const sentences: string[] = [];
  for (const sentence of sentencesOf(reply))
    if (sentences.length > 0 && !/[\p{L}\p{N}]/u.test(sentence.replace(CITATION, "")))
      sentences[sentences.length - 1] += ` ${sentence}`;
    else sentences.push(sentence);
  return sentences;
}

/**
 * The words sent for a model's reply, and how the actor knows each thing they say of the world: what
 * of the reply says nothing of the world, then each claim with its source. A sentence that cites a
 * recorded tool result is a claim that rests on it, and is held to that record as any other is.
 */
export function sourcedReply(
  answer: ModelReply,
  context: ReplyContext,
): { readonly text: string; readonly sources?: readonly ReplySource[] } {
  const { input, actorId, things, records } = context;
  const naming = namingOf(context);
  const byKey = new Map(records.map((record) => [record.key, record]));
  const sources: ReplySource[] = [];
  const admitted = new Set<string>();
  const admit = (says: string, source: string): void => {
    const record = byKey.get(source.trim());
    const bare = says.replace(CITATION, "").replace(/\s+/gu, " ").trim();
    if (record === undefined || !stated(bare, record.statements, naming)) return;
    const said = withoutEnd(bare, " .!…").toLowerCase();
    if (admitted.has(said)) return;
    admitted.add(said);
    const { how, parts, record: held, words } = record;
    const claim = /[.!…\]]$/u.test(says.trim()) ? says.trim() : `${says.trim()}.`;
    sources.push({ claim, words, how, ...(parts && { parts }), record: held });
  };
  const kept: string[] = [];
  const own = [
    ...things.filter(({ objectId }) => objectId === actorId).map(({ label }) => label),
    actorId.split(/[.:]/u).at(-1)!,
  ];
  const names = things.map(({ label }) => label);
  for (const sentence of citedSentences(answer.reply)) {
    const cited = sentence.match(CITATION);
    if (cited !== null) admit(sentence, cited.find((citation) => byKey.has(citation)) ?? cited[0]);
    else {
      const said = conversational(sentence, { input, names, own });
      if (said !== undefined) kept.push(said);
    }
  }
  for (const { says, source } of answer.claims ?? []) admit(says, source);
  const text = [...kept, ...sources.flatMap(({ claim, words }) => [claim, `${words}.`])].join(" ");
  return {
    text: text === "" ? NOTHING_KNOWN : text,
    ...(sources.length > 0 && { sources }),
  };
}
