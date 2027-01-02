import {
  ContractDecodeError,
  type ConversationMessage,
  type HearingReview,
  hearingWindow,
  string,
} from "@clockgrove/contracts/client";

export type HearingRequest =
  | {
      readonly turnMedia: "memory";
      readonly sessionId: string;
      readonly sequence: number;
      readonly source: number;
    }
  | {
      readonly turnMedia: "review";
      readonly gameId: string;
      readonly actor: string;
      readonly from: number;
      readonly until: number;
    };

export function clip(value: unknown, path: string) {
  const id = string(value, path);
  if (!/^(?:[0-9a-f]{64}|turn-[0-9a-f]{32})$/u.test(id))
    throw new ContractDecodeError(path, "expected a turn media or radio id");
  return id;
}

/** The participant already has the reply. Send only its position and the source index. */
export function memoryRequest(reply: ConversationMessage, source: number): HearingRequest | null {
  return reply.role === "actor" && reply.grounding?.sources?.[source]?.memory
    ? { turnMedia: "memory", sessionId: reply.sessionId, sequence: reply.sequence, source }
    : null;
}

/** Avoid a round trip for an invalid window or silence in the released account. */
export function reviewRequest(
  gameId: string,
  character: HearingReview,
  from: number,
  until: number,
): HearingRequest | null {
  return hearingWindow(character, from, until)?.sounds.length
    ? { turnMedia: "review", gameId, actor: character.actor, from, until }
    : null;
}
