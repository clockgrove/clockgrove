import {
  judgePersonalDetails,
  PERSONAL_DETAIL_KINDS,
  type PersonalDetailsPolicy,
  type ShadowDecider,
} from "@clockgrove/application";
import { findSensitiveText } from "@clockgrove/runtime/sensitive-text";
import type { CallOptions, Describer, Transcriber } from "./ports.js";

export const DESCRIBE_INSTRUCTIONS =
  "Describe what the photo shows in one to three plain sentences. Never identify, name or guess who anyone is, their age, or anything personal about them. Do not copy any readable text that looks personal, such as names, addresses, phone numbers or account numbers.";

/**
 * The runtime exports no policy constant: it parses the moderation judge's policy from operator
 * config. The desk names its own; `judgePersonalDetails` sends only the alias and version, and the
 * decider's alias route, set by the operator, chooses the model.
 */
export const MEDIA_WORDS_POLICY: PersonalDetailsPolicy = {
  policyVersion: "media-words@1",
  modelAlias: "media.words",
  model: "operator-routed",
  confidenceThreshold: 6500,
  maxCostMicrousd: 1000,
};

export type WordsResult =
  | { readonly status: "clear"; readonly text: string; readonly costMicrousd: number }
  | { readonly status: "refused"; readonly costMicrousd: number };

export async function screenText(
  texts: readonly string[],
  decider: ShadowDecider,
  options: CallOptions,
): Promise<{ readonly status: "clear" | "hit" | "unjudged"; readonly costMicrousd: number }> {
  if (options.signal.aborted) throw options.signal.reason;
  // No authored-content exemption: media words are never written by a world's author.
  if (texts.some((text) => findSensitiveText(text).length > 0))
    return { status: "hit", costMicrousd: 0 };
  if (texts.every((text) => text.trim() === "")) return { status: "clear", costMicrousd: 0 };
  const judgement = await judgePersonalDetails({
    text: texts.join("\n"),
    world: { names: [], places: [] },
    policy: MEDIA_WORDS_POLICY,
    decider,
    callId: crypto.randomUUID(),
    kinds: PERSONAL_DETAIL_KINDS,
  });
  const costMicrousd = judgement.costMicrousd ?? 0;
  if (judgement.status === "unjudged") return { status: "unjudged", costMicrousd };
  // Open-space semantics for every kind: there is no sender who could confirm a detail is theirs.
  return { status: judgement.kinds.length > 0 ? "hit" : "clear", costMicrousd };
}

async function screened(
  words: { readonly text: string; readonly costMicrousd: number },
  decider: ShadowDecider,
  options: CallOptions,
): Promise<WordsResult> {
  const screen = await screenText([words.text], decider, options);
  const costMicrousd = words.costMicrousd + screen.costMicrousd;
  return screen.status === "clear"
    ? { status: "clear", text: words.text, costMicrousd }
    : { status: "refused", costMicrousd };
}

export async function photoWords(
  jpeg: Uint8Array,
  deps: { readonly describer: Describer; readonly decider: ShadowDecider },
  options: CallOptions,
): Promise<WordsResult> {
  const words = await deps.describer.describe(jpeg, {
    signal: options.signal,
    instructions: DESCRIBE_INSTRUCTIONS,
  });
  return screened(words, deps.decider, options);
}

export async function soundWords(
  m4a: Uint8Array,
  deps: { readonly transcriber: Transcriber; readonly decider: ShadowDecider },
  options: CallOptions,
): Promise<WordsResult> {
  const words = await deps.transcriber.transcribe(m4a, { signal: options.signal });
  return screened(words, deps.decider, options);
}
