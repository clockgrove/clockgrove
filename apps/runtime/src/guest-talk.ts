// A shared guest talking with a resident (issue 2192): both lines are journaled speech, and between
// them runs the resident's ordinary Talk turn, in a session the guest and the resident alone share.

import type { ConversationResponse, RuntimeAuthorizationContext } from "@clockgrove/application";
import { validSpeechText } from "@clockgrove/application";
import {
  type BrowserScope,
  ContractDecodeError,
  decodeCreateConversationRequest,
  decodeTalkRequest,
  GUEST_TALK_ID_PREFIX,
  type JournaledSource,
  type ObjectId,
  type ReplySource,
  type TalkCommandOutcome,
  withoutEnd,
} from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import { sha256Hex } from "@clockgrove/kernel";
import {
  type ActInstallation,
  ALOUD_THREAD,
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  type ResidentLines,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { visitorPolicyOf } from "./visitors.js";

/** What a resident says when it has no other answer and its author wrote no `unavailable` line. */
const DEFAULT_PLAIN_LINE = "I can't talk just now.";
/** What a resident says when the world refused what it tried: its own words said it would. */
export const DECLINED_LINE = "I can't do that.";
/** What a guest is told when its words were not said, so no one near it heard them. */
export const UNHEARD_REASON = "Your words were not said or kept. Try again later.";
/** What a guest is told when an operator's moderation refused the turn: no resident speaks for it. */
const MODERATION_REASONS: Readonly<Partial<Record<string, string>>> = {
  conversation_muted: "This world's operator has muted them, so they cannot answer.",
  principal_suspended:
    "This world's operator has suspended you from talking with its residents, so they do not answer.",
  principal_rate_limited:
    "This world's operator has limited how often you may talk with its residents. Try again later.",
  principal_warned:
    "This world's operator warns you about how you talk with its residents. They did not answer this; if it goes on, you may be suspended.",
};

/** The reason a refused turn gives the guest when moderation refused it; none for any other cause. */
export const moderationReason = (code: string | undefined) =>
  code !== undefined && Object.hasOwn(MODERATION_REASONS, code)
    ? MODERATION_REASONS[code]
    : undefined;
/** The longest line of visitor speech (`validSpeechText`). */
const LINE_LIMIT = 512;
/**
 * Decision: an answer is at most this many lines, 2,048 characters. The model is asked for one to
 * three short sentences, so more is a runaway reply; a crisis referral still fits whole.
 */
const MAX_LINES = 4;

export interface GuestTalkRequest {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
  readonly messageId: string;
  readonly text: string;
}

export function decodeGuestTalkRequest(value: unknown): GuestTalkRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("guestTalk", "expected a record");
  const { actorId, messageId, text, ...scope } = value as Record<string, unknown>;
  const { actorId: resident } = decodeCreateConversationRequest({ ...scope, actorId });
  const talk = decodeTalkRequest({ ...scope, sessionId: "guest-talk", messageId, text });
  return { scope: talk.scope, actorId: resident, messageId: talk.messageId, text: talk.text };
}

/** Names both lines of one talk: a retry of the same message builds the same commands. */
export function guestTalkId(principalId: string, talk: Omit<GuestTalkRequest, "text">) {
  const { tenantId, worldId, timelineId } = talk.scope;
  const key = [tenantId, worldId, timelineId, principalId, talk.actorId, talk.messageId];
  return `${GUEST_TALK_ID_PREFIX}${sha256Hex(new TextEncoder().encode(JSON.stringify(key)))}`;
}

/** The command of the guest's own first line, or sound, in a talk. */
export const guestSaidId = (talkId: string) => `${talkId}:said`;

/** The guest's one session with a resident, so the resident remembers what they said before. */
export const guestThread = (actorId: string) => `${ALOUD_THREAD}${actorId}`;

/** The runtime reserves this message namespace for visitor talk, including resumed turns. */
export const spokenTurn = (turn: { messageId: string }) =>
  turn.messageId.startsWith(GUEST_TALK_ID_PREFIX);
export const spokenSession = (session: { threadId?: string; actorId: string }) =>
  session.threadId === guestThread(session.actorId);

/**
 * The guest's context for this one turn. Its stored membership holds no `conversation`, so no other
 * conversation route opens to a guest.
 */
export function guestTurnContext(context: TrustedExecutionContext): TrustedExecutionContext {
  return constructTrustedExecutionContext({
    ...context,
    privacyCeiling: {
      ...context.privacyCeiling,
      allowedCategories: [
        ...new Set([...context.privacyCeiling.allowedCategories, "conversation"]),
      ],
    },
  });
}

function linesOf(text: string): { readonly lines: string[]; readonly rest: string } {
  let rest = text.replaceAll("\u0000", "").toWellFormed().trim();
  const lines: string[] = [];
  while (rest !== "" && lines.length < MAX_LINES) {
    let end = rest.length;
    if (end > LINE_LIMIT) {
      const space = rest.slice(0, LINE_LIMIT + 1).search(/\s\S*$/u);
      end = space > 0 ? space : LINE_LIMIT;
      // Never split a surrogate pair.
      if (/[\uD800-\uDBFF]/u.test(rest[end - 1]!)) end -= 1;
    }
    lines.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  return { lines: lines.filter(validSpeechText), rest };
}

type Cut = NonNullable<ConversationResponse["cut"]>;

/** `text` as the lines a resident says aloud: whole words where they fit, none when it holds none. */
export const spokenLines = (text: string): string[] => linesOf(text).lines;

/** How much of `text` there is without its spaces, which lines may lose. */
const solid = (text: string) => text.replace(/[\s\0]+/gu, "").length;

/**
 * For each line `text` is said in, how many claims were said in full by its end, by place: a cut
 * after a sentence begins as the whole does, at least up to that sentence's end.
 */
function claimsByLine(text: string, sentences: number, first: Cut["first"]): number[] {
  const said = Array.from({ length: sentences }, (_, index) => {
    const part = first(index + 1);
    let end = 0;
    while (end < part.text.length && part.text[end] === text[end]) end += 1;
    return { end: solid(text.slice(0, end)), claims: part.sources?.length ?? 0 };
  });
  let heard = 0;
  return spokenLines(text).map((line) => {
    heard += solid(line);
    return Math.max(0, ...said.map(({ end, claims }) => (end <= heard ? claims : 0)));
  });
}

const spaced = (text: string) => text.replace(/\s+/gu, " ").trim();

/** A source given aloud, and where the rest of it was said. */
export interface SaidSource extends Omit<JournaledSource, "saidIn"> {
  /** The earlier of these lines that said some of it. */
  readonly lines: readonly number[];
  /** Its claim is in none of these lines: the speaker answers for what they said before. */
  readonly before?: true;
}

/**
 * For each of `lines`, the sources whose words it finishes saying. One the reply holds beside its words
 * and did not say aloud, as an authored line's, is left out: whoever was near did not hear it.
 */
export function sourcesSaid(
  lines: readonly string[],
  sources: readonly Pick<ReplySource, "claim" | "words" | "how">[],
): readonly (readonly SaidSource[])[] {
  const said = lines.map((): SaidSource[] => []);
  let text = "";
  const ends = lines.map((line) => {
    text = spaced(`${text} ${line}`);
    return text.length;
  });
  const saying = (start: number, end: number) =>
    ends.flatMap((at, line) => (at > start && (ends[line - 1] ?? 0) < end ? [line] : []));
  let from = 0;
  for (const { claim, words, how } of sources) {
    // "How do you know?" is answered with the claim, a colon and its source.
    const claimed = withoutEnd(spaced(claim), ".!?");
    const start = text.indexOf(claimed, from);
    if (start >= 0) from = start + claimed.length;
    const source = spaced(words);
    // Only a complete attribution immediately following this claim belongs to it.
    // A script explanation says just the source of a previous line.
    const separator = start < 0 ? "" : /^[.:!?]+ /u.exec(text.slice(from))?.[0];
    if (separator === undefined) continue;
    const given = from + separator.length;
    if (
      !text.startsWith(source, given) ||
      !/^(?:[.!?]+(?: |$)|$)/u.test(text.slice(given + source.length))
    )
      continue;
    const spoken = saying(given, given + source.length);
    const last = spoken.at(-1)!;
    const claiming = start < 0 ? [] : saying(start, from);
    const all = new Set([...claiming, ...spoken]);
    all.delete(last);
    said[last]!.push({
      claim,
      words,
      way: how.way,
      lines: [...all],
      ...(start < 0 && { before: true }),
      ...(claiming.length > 1 && claiming.includes(last) && { endsClaim: true }),
    });
  }
  return said;
}

/**
 * The lines that said `claim`, as events: those the speaker's latest source for it already names, so that
 * asking again never loses them, or else the ones among its last lines that together said it; undefined
 * when none did.
 */
export function linesClaiming(
  claim: string,
  { lines, sourced }: ResidentLines,
): readonly string[] | undefined {
  const named = sourced.get(claim);
  if (named) return named;
  const claimed = spaced(claim);
  for (let newest = 0; newest < lines.length; newest++)
    for (let count = 1; count <= MAX_LINES && newest + count <= lines.length; count++) {
      const said = lines.slice(newest, newest + count).reverse();
      if (spaced(said.map(({ text }) => text).join(" ")) === claimed)
        return said.map(({ eventId }) => eventId);
    }
  return undefined;
}

/**
 * A reply as it is said aloud: its first sentences that fit whole, with the sources of those alone.
 * What is kept is what was heard, so no later turn reads a sentence that was left out.
 */
export function aloud({ cut, ...reply }: ConversationResponse): ConversationResponse {
  if (cut === undefined) {
    // One line, as its author wrote it: past the limit it stops at a word, and claims no more.
    const { lines, rest } = linesOf(reply.text);
    // Its claims are the whole line's, heard once all of it is.
    const claims = lines.map((_, at) => (at + 1 < lines.length ? 0 : (reply.sources?.length ?? 0)));
    const spoken = { sentences: 1, claims };
    if (rest === "") return { ...reply, spoken };
    const text = lines.join(" ");
    const sources = reply.sources?.map((source) =>
      source.record.kind === "script" ? { ...source, claim: text } : source,
    );
    return { ...reply, text, ...(sources && { sources }), spoken };
  }
  const said = (sentences: number, text: string) => ({
    spoken: { sentences, claims: claimsByLine(text, sentences, cut.first) },
  });
  if (linesOf(reply.text).rest === "") return { ...reply, ...said(cut.sentences, reply.text) };
  let sentences = Math.max(cut.sentences - 1, 0);
  while (sentences > 0 && linesOf(cut.first(sentences).text).rest !== "") sentences -= 1;
  const { sources: _, ...whole } = reply;
  const kept = cut.first(sentences);
  return { ...whole, ...kept, ...said(sentences, kept.text) };
}

/**
 * What became of the resident's own attempt. A refusal carries the world's words, without the
 * engine's prefix; words that name an engine id (`wick.bettany`) are left out, as guests read names.
 */
export function residentAct(command: TalkCommandOutcome) {
  if (command.status === "committed") return { status: "done" as const };
  const reason = /^World command refused: (.*\s.*)$/su.exec(command.summary)?.[1];
  const said = reason !== undefined && !/\S\.\S/u.test(reason);
  return { status: "declined" as const, ...(said && { reason }) };
}

/** The line the pack's author wrote for a resident with no other answer. */
export async function readPlainLine(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly tenantId: string; readonly worldId: string },
  actorId: string,
  installation?: ActInstallation,
): Promise<string> {
  const reader = new PostgreSqlWorldOwnerReader(client);
  const world = scope as Parameters<PostgreSqlWorldOwnerReader["installedResources"]>[1];
  const installed = installation
    ? (await reader.actContent(authorization, world, installation)).installed
    : await reader.installedResources(authorization, world, "policies");
  return plainLineOf(
    actorId,
    installed.resources
      .filter(({ kind }) => kind === "policies")
      .map((resource) => decodeResource(resource.content, resource.path)),
  );
}

export function plainLineOf(actorId: string, policies: readonly unknown[]) {
  const policy = visitorPolicyOf(policies);
  return policy?.entities.find(({ id }) => id === actorId)?.unavailable ?? DEFAULT_PLAIN_LINE;
}
