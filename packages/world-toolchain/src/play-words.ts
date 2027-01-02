import {
  decodeVisitorSpeech,
  isPlaced,
  type JournalEventDraft,
  ruleChanges,
  VISITOR_SPEECH,
  visitorsOf,
} from "../../application/src/index.js";
import type { CommandId } from "../../contracts/src/index.js";
import type { WorldState } from "../../domain/src/index.js";
import {
  hasFullDetail,
  resolveAnchoredPerception,
  senseSubject,
  type WorldPerceptionPolicy,
} from "../../kernel/src/index.js";
import type { Position } from "./play-world.js";

function mentions(text: string, phrase: string) {
  if (!phrase) return false;
  const line = text.toLowerCase().replace(/\s+/gu, " ");
  const letter = /[\p{L}\p{N}]/u;
  for (let start = line.indexOf(phrase); start >= 0; start = line.indexOf(phrase, start + 1)) {
    if (!letter.test(line[start - 1] ?? "") && !letter.test(line[start + phrase.length] ?? ""))
      return true;
  }
  return false;
}

// A trial inherits its parent's knowledge. Only copy it when a seat learns something.
export function remember(
  position: Pick<Position, "words">,
  player: number,
  words: ReadonlySet<string>,
  texts: string[],
) {
  const known = new Set(position.words?.[player]);
  const previous = known.size;
  for (const word of words) {
    const phrase = word.trim().toLowerCase().replace(/\s+/gu, " ");
    if (texts.some((text) => mentions(text, phrase))) known.add(word);
  }
  if (known.size !== previous) position.words = { ...position.words, [player]: [...known].sort() };
  return known;
}

export function hear(
  position: Pick<Position, "words">,
  words: ReadonlySet<string>,
  seats: ReadonlyMap<string, number>,
  state: WorldState,
  policy: WorldPerceptionPolicy | undefined,
  commandId: CommandId,
  event: JournalEventDraft,
  heard?: (player: number, text: string) => void,
) {
  if (event.type !== VISITOR_SPEECH && event.type !== "character.called") return;
  const speech = event.type === VISITOR_SPEECH ? decodeVisitorSpeech(event) : undefined;
  if (speech?.kind === "emote") return;
  const call =
    !speech && policy
      ? ruleChanges([{ ...event, commandId, partitionSequence: 1n }]).kernelEvents[0]?.event
      : undefined;
  for (const body of visitorsOf(state).all().filter(isPlaced)) {
    const player = seats.get(body.personaId);
    if (!player) continue;
    const anchor = {
      observerId: `scene:${body.personaId}`,
      spaceId: body.spaceId,
      ceiling: "full",
    } as const;
    if (speech) {
      if (speech.spaceId !== body.spaceId) continue;
      if (speech.kind === "whisper") {
        if (
          speech.recipientPersonaId !== body.personaId ||
          speech.recipientPrincipalId !== body.principalId ||
          speech.recipientWorldMembershipId !== body.worldMembershipId
        )
          continue;
      } else if (policy) {
        const resident =
          speech.speakerActorId && state.entities.find((e) => e.objectId === speech.speakerActorId);
        if (speech.speakerActorId && !resident) continue;
        if (
          !hasFullDetail(
            senseSubject(state, policy, anchor, resident, event.eventId, "sound"),
            anchor.observerId,
          )
        )
          continue;
      }
      heard?.(player, speech.text);
      remember(position, player, words, [speech.text]);
    } else if (policy && call?.type === "character.called") {
      const sensed = resolveAnchoredPerception(
        state,
        { eventId: event.eventId, commandId, kernelEvent: call },
        policy,
        anchor,
        "sound-only",
      );
      if (sensed?.detailLevel === "full" && sensed.modality === "sound") {
        heard?.(player, call.payload.text);
        remember(position, player, words, [call.payload.text]);
      }
    }
  }
}
