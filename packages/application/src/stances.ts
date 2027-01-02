import {
  type GamesState,
  guardedSubjects,
  hearingReceipt,
  hearSubjects,
  type StanceSpeaker,
  type StancesAnswered,
  type StancesHeard,
  type StancesPolicy,
  type StancesState,
  stanceGames,
  stanceReading,
  stanceReplies,
} from "@clockgrove/domain";
import { type CanonicalNode, decodeCanonicalNode } from "./canonical-node.js";
import type { WorldCommandResult } from "./world-command/types.js";

type HeardTurn = StancesHeard & { readonly repeat?: boolean | undefined };

export function storedHearing(value: unknown): HeardTurn | undefined {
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
  readonly heard: HeardTurn | undefined;
  readonly reading: ReturnType<typeof stanceReading>;
  readonly guarded: ReturnType<typeof guardedSubjects>;
  readonly gameClosings: boolean;
  readonly replies: (
    speaker: StanceSpeaker,
    open: GamesState["open"],
  ) => ReturnType<typeof stanceReplies>;
} {
  const installed = (policy ?? undefined) as StancesPolicy | undefined;
  const decoded = states.map((node) => decodeCanonicalNode(node) as StancesState);
  const ended = decoded.flatMap((state) => state.ended);
  const closed = decoded.flatMap((state) => state.closed).filter((one) => one.actorId === actorId);
  return {
    gameClosings: closed.some((one) => one.games.length > 0),
    get reading() {
      return stanceReading(installed, actorId);
    },
    heard: hearSubjects(installed, actorId, text),
    replies: (speaker, open) =>
      installed
        ? stanceReplies(
            installed,
            {
              ended,
              closed,
            },
            actorId,
            speaker,
            stanceGames(open, speaker).map((game) => game.gameId),
          )
        : [],
    guarded: guardedSubjects(installed, { ended }, actorId),
  };
}

/** A question about an already delivered answer gets ordinary Talk context. A request
 * to repeat can name no subject at all. Never discard a claim that the world must hear. */
export async function stanceForReply(
  hearing: ReturnType<typeof stancesOnMessage>,
  turn: HeardTurn | undefined,
  speaker: StanceSpeaker,
  input: string,
  history: AsyncIterable<{ sequence: number; words: string }> | undefined,
  openGames: () => Promise<GamesState["open"]>,
): Promise<{ raised: StancesHeard | undefined; followUp?: number }> {
  const { repeat, ...heard } = turn ?? { subjects: [], claims: [] };
  const raised = heard.subjects.length ? heard : undefined;
  const original = { raised };
  if (!history || raised?.claims.length) return original;
  const request = input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^(?:(?:sorry|please|pardon|hey|(?:can|could|would|will) you) )+/u, "")
    .replace(/ please$/u, "");
  const again =
    repeat ||
    /^repeat(?: |$)/u.test(request) ||
    /^(?:(?:say|tell me|read|give me|go over)(?: .*)? )?(?:again|once more|one more time)$/u.test(
      request,
    );
  if (again && raised) return original;
  if (!again && !raised) return original;
  const replies = hearing.replies(speaker, hearing.gameClosings ? await openGames() : []);
  if (!replies.length) return original;
  if (!raised) {
    for await (const { words } of history) {
      const previous = replies.find((reply) => reply.words === words);
      return previous ? { raised: { subjects: [previous.subject], claims: [] } } : original;
    }
    return original;
  }
  const subjects = raised.subjects;
  const pending = new Map(
    replies
      .filter((reply) => subjects.includes(reply.subject))
      .map((reply) => [reply.subject, reply]),
  );
  if (pending.get(subjects[0]!)?.closed) return original;
  let followUp: number | undefined;
  for await (const { sequence, words } of history) {
    for (const [subject, reply] of pending) {
      if (!reply.closed && reply.words === words) {
        pending.delete(subject);
        followUp ??= sequence;
      }
    }
    if (!pending.size && followUp !== undefined) return { raised: undefined, followUp };
  }
  const first = subjects.find((subject) => pending.has(subject));
  return first
    ? { raised: { ...raised, subjects: [first, ...subjects.filter((id) => id !== first)] } }
    : original;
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
