import {
  guardedSubjects,
  hearingReceipt,
  hearSubjects,
  type StanceSpeaker,
  type StancesAnswered,
  type StancesHeard,
  type StancesPolicy,
  type StancesState,
  stanceReading,
  stanceReplies,
} from "@clockgrove/domain";
import { type CanonicalNode, decodeCanonicalNode } from "./canonical-node.js";
import type { WorldCommandResult } from "./world-command/types.js";

export function storedHearing(value: unknown): StancesHeard | undefined {
  return hearingReceipt.safeParse(value).data;
}

/** Who speaks to a character, what of its declared subjects they raise, and the message it was in. */
export interface StanceAsked {
  readonly actorId: string;
  readonly speaker: { readonly principalId: string; readonly personaId: string };
  readonly heard: StancesHeard;
  readonly sessionId: string;
  readonly messageId: string;
  /** Another reply stands in for the character's, so it hears what was said and says nothing. */
  readonly silent: boolean;
}

/**
 * What an installed pack's stances make of a message to `actorId`: the subjects it raises, if any, and
 * those the character does not tell now, by `states`, the stances as each part of the world holds them.
 */
export function stancesOnMessage(
  /** `stances` of the world's behaviour policy, checked when the pack was installed. */
  policy: unknown,
  states: readonly CanonicalNode[],
  actorId: string,
  text: string,
): {
  readonly heard: StancesHeard | undefined;
  readonly reading: ReturnType<typeof stanceReading>;
  readonly guarded: ReturnType<typeof guardedSubjects>;
  readonly replies: (speaker: StanceSpeaker) => ReturnType<typeof stanceReplies>;
} {
  const installed = (policy ?? undefined) as StancesPolicy | undefined;
  const decoded = states.map((node) => decodeCanonicalNode(node) as StancesState);
  const ended = decoded.flatMap((state) => state.ended);
  return {
    get reading() {
      return stanceReading(installed, actorId);
    },
    heard: hearSubjects(installed, actorId, text),
    replies: (speaker) =>
      installed
        ? stanceReplies(
            installed,
            {
              ended,
              closed: decoded.flatMap((state) => state.closed),
            },
            actorId,
            speaker,
          )
        : [],
    guarded: guardedSubjects(installed, { ended }, actorId),
  };
}

/** A question about an already delivered answer gets ordinary Talk context. A request
 * to repeat can name no subject at all. Never discard a claim that the world must hear. */
export async function stanceForReply(
  hearing: ReturnType<typeof stancesOnMessage>,
  heard: StancesHeard | undefined,
  speaker: StanceSpeaker,
  input: string,
  history: AsyncIterable<{ sequence: number; words: string }>,
): Promise<{ raised: StancesHeard | undefined; followUp?: number }> {
  const original = { raised: heard };
  if (heard?.claims.length) return original;
  const request = input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^(?:please )?(?:(?:can|could|would|will) you )?(?:please )?/u, "")
    .replace(/ please$/u, "");
  const repeat =
    /^(?:repeat(?: (?:that|it|yourself|what you said))?|(?:say|tell me) (?:that|it) (?:again|once more)|once more|again)$/u.test(
      request,
    );
  if (!repeat && (!heard || /^(?:repeat |say .* again$)/u.test(request))) return original;
  const replies = hearing.replies(speaker);
  if (!replies.length) return original;
  for await (const { sequence, words } of history) {
    const previous = replies.find(
      (reply) => (repeat || reply.subject === heard?.subjects[0]) && reply.words === words,
    );
    if (previous)
      return repeat
        ? { raised: { subjects: [previous.subject], claims: [] } }
        : { raised: undefined, followUp: sequence };
  }
  return original;
}

/** The subjects a stored prompt was marked with: rules answer that turn, and no model reads it. */
export function stancesInPrompt(prompt: string): StancesHeard | undefined {
  try {
    return (JSON.parse(prompt.split("\n", 1)[0]!) as { stances?: StancesHeard }).stances;
  } catch {
    return undefined;
  }
}

/** What a character said by its stances, or undefined when the world refused the act. */
export function stanceLines({ events }: Pick<WorldCommandResult, "events">): string | undefined {
  const recorded = events.find(({ type }) => type === "social.answered")?.payload as
    | { readonly kernelEvent: CanonicalNode }
    | undefined;
  if (recorded === undefined) return undefined;
  const { payload } = decodeCanonicalNode(recorded.kernelEvent) as { payload: StancesAnswered };
  return payload.answers[0]?.said.words;
}
