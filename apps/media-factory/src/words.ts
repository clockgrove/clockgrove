import {
  judgePersonalDetails,
  PERSONAL_DETAIL_KINDS,
  type PersonalDetailsPolicy,
  type ShadowDecider,
} from "@clockgrove/application";
import { findSensitiveText } from "@clockgrove/runtime/sensitive-text";
import type { CallOptions, Describer, Transcriber, TranscriptTimes } from "./ports.js";

export const DESCRIBE_INSTRUCTIONS =
  "Describe what the photo shows in one to three plain sentences. Never identify, name or guess who anyone is, their age, or anything personal about them. Do not copy any readable text that looks personal, such as names, addresses, phone numbers or account numbers.";

/**
 * The runtime exports no policy constant: it parses the moderation judge's policy from operator
 * config. The factory names its own; `judgePersonalDetails` sends only the alias and version, and the
 * decider's alias route, set by the operator, chooses the model.
 */
export const MEDIA_WORDS_POLICY: PersonalDetailsPolicy = {
  policyVersion: "media-words@1",
  modelAlias: "media.words",
  model: "operator-routed",
  confidenceThreshold: 6500,
  maxCostMicrousd: 1000,
};

/** The factory's own questions, asked in the same judge call as the engine's personal-details ones. */
export const WORDS_QUESTIONS = {
  sexual_content:
    "Does the text describe or contain nudity or sexual content, of anyone at any age, or a sexual act?",
  names_person:
    "Does the text name anyone or say who anyone is: a first name, surname, nickname or title for a particular person, a name read from a badge, sign or screen, or a guess at someone's identity? Plain descriptions such as 'a woman' or 'two children' are not.",
} as const;
export type WordsQuestion = keyof typeof WORDS_QUESTIONS;

/** Each paid call's cost as it settles; null when the call may have been charged an unknown amount. */
export type Account = (costMicrousd: number | null) => void;
export type WordsOptions = CallOptions & { readonly account?: Account };

export type WordsResult =
  | {
      readonly status: "clear";
      readonly text: string;
      readonly times?: TranscriptTimes;
      readonly costMicrousd: number;
    }
  | {
      readonly status: "refused";
      readonly category: "words" | "sexual-content" | "no-words";
      readonly costMicrousd: number;
    };
export type ScreenStatus = "clear" | "personal" | "sexual" | "named" | "unjudged";

function charged(outcome: { costMicrousd: number | null; reservedMicrousd?: number }) {
  // A call whose cost is unknown is charged its reservation, as the gateway settles it.
  return outcome.costMicrousd ?? outcome.reservedMicrousd ?? null;
}

export async function screenText(
  texts: readonly string[],
  decider: ShadowDecider,
  options: WordsOptions & { readonly ask?: readonly WordsQuestion[] },
): Promise<{ readonly status: ScreenStatus; readonly costMicrousd: number }> {
  if (options.signal.aborted) throw options.signal.reason;
  // No authored-content exemption: media words are never written by a world's author.
  if (texts.some((text) => findSensitiveText(text).length > 0))
    return { status: "personal", costMicrousd: 0 };
  if (texts.every((text) => text.trim() === "")) return { status: "clear", costMicrousd: 0 };
  const ask = options.ask ?? [];
  let answers: Readonly<Record<string, boolean>> | undefined;
  let cost: number | null = null;
  // The engine's check runs as it is; the factory's questions ride in the same call.
  const asking: ShadowDecider = {
    async pick(request) {
      const outcome = await decider.pick({
        ...request,
        questions: {
          ...request.questions,
          ...Object.fromEntries(ask.map((name) => [name, WORDS_QUESTIONS[name]])),
        },
      });
      cost = charged(outcome);
      if (outcome.status === "completed") answers = outcome.answers;
      return outcome;
    },
  };
  const judgement = await judgePersonalDetails({
    text: texts.join("\n"),
    world: { names: [], places: [] },
    policy: MEDIA_WORDS_POLICY,
    decider: asking,
    callId: crypto.randomUUID(),
    kinds: PERSONAL_DETAIL_KINDS,
  });
  const known = judgement.costMicrousd ?? cost;
  options.account?.(known);
  const costMicrousd = known ?? 0;
  if (judgement.status === "unjudged") return { status: "unjudged", costMicrousd };
  // Open-space semantics for every kind: there is no sender who could confirm a detail is theirs.
  if (judgement.kinds.length > 0) return { status: "personal", costMicrousd };
  // The engine's moderation questions are asked too; sexual content involving a minor refuses.
  if (answers?.sexual_minors === true) return { status: "sexual", costMicrousd };
  // The factory's own questions must be answered no; a missing answer is no answer.
  if (ask.includes("sexual_content") && answers?.sexual_content !== false)
    return { status: answers?.sexual_content === true ? "sexual" : "unjudged", costMicrousd };
  if (ask.includes("names_person") && answers?.names_person !== false)
    return { status: answers?.names_person === true ? "named" : "unjudged", costMicrousd };
  return { status: "clear", costMicrousd };
}

async function screened(
  words: { readonly text: string; readonly costMicrousd: number },
  decider: ShadowDecider,
  options: WordsOptions,
  ask: readonly WordsQuestion[],
): Promise<WordsResult> {
  const screen = await screenText([words.text], decider, { ...options, ask });
  const costMicrousd = words.costMicrousd + screen.costMicrousd;
  if (screen.status === "clear") return { status: "clear", text: words.text, costMicrousd };
  return {
    status: "refused",
    category: screen.status === "sexual" ? "sexual-content" : "words",
    costMicrousd,
  };
}

/** Runs one paid call, reporting its cost, or null when it failed after it may have been charged. */
async function accounted<T extends { readonly costMicrousd: number }>(
  options: WordsOptions,
  work: () => Promise<T>,
): Promise<T> {
  options.signal.throwIfAborted();
  let result: T;
  try {
    result = await work();
  } catch (error) {
    options.account?.(null);
    throw error;
  }
  options.account?.(result.costMicrousd);
  return result;
}

export async function photoWords(
  jpeg: Uint8Array,
  deps: { readonly describer: Describer; readonly decider: ShadowDecider },
  options: WordsOptions,
): Promise<WordsResult> {
  const words = await accounted(options, () =>
    deps.describer.describe(jpeg, { signal: options.signal, instructions: DESCRIBE_INSTRUCTIONS }),
  );
  // A photo always has something to describe; no words is a failed description.
  if (words.text.trim() === "") throw new Error("The describer gave an empty description");
  return screened(words, deps.decider, options, ["sexual_content", "names_person"]);
}

/**
 * Whether a transcript holds any word that can be checked: a letter or digit left once the
 * transcriber's bracketed notes ("[music]", "(inaudible)") are taken out.
 */
export function hasClearWords(text: string): boolean {
  const spoken = text.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}|<[^>]*>|\*[^*]*\*/gu, " ");
  return /[\p{L}\p{N}]/u.test(spoken);
}

export async function soundWords(
  m4a: Uint8Array,
  deps: { readonly transcriber: Transcriber; readonly decider: ShadowDecider },
  options: WordsOptions,
): Promise<WordsResult> {
  const words = await accounted(options, () =>
    deps.transcriber.transcribe(m4a, { signal: options.signal }),
  );
  // A recording nothing could check never passes: no clear words is its own appealable refusal.
  if (!hasClearWords(words.text))
    return { status: "refused", category: "no-words", costMicrousd: words.costMicrousd };
  const result = await screened(words, deps.decider, options, ["sexual_content"]);
  return result.status === "clear" && words.times ? { ...result, times: words.times } : result;
}
