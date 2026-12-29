import { decodePerceptionRecorded, type PerceptionRecordedPayload } from "@clockgrove/contracts";
import { VISITOR_SPEECH } from "../visitor/events.js";
import { isRecord } from "../visitor/reading.js";
import type { Acting } from "./acting.js";
import { commandPerceptions } from "./perceive.js";
import { LEARNED_READ_LIMIT, type WorldCommandAppend } from "./types.js";

export type CharacterMemory = ReadonlyMap<
  string,
  readonly {
    perception: PerceptionRecordedPayload;
    words?: string;
  }[]
>;

/** Newest first. Earlier acts in this command have no committed episode yet. */
export function residentMemory(
  acting: Acting,
  step: WorldCommandAppend,
  actorId: string,
  stored?: CharacterMemory,
) {
  const { locked, perception, request } = acting;
  if (!perception || !step.state || !perception.policy.actors.includes(actorId)) return [];
  const memory: object[] = [];
  function add(p: PerceptionRecordedPayload, words?: string) {
    if (!p.perceived || p.provenance.ownerActorId !== actorId) return;
    // A handling label can be less specific than the underlying target.
    const { targetId, ...seen } = p.perceived;
    memory.push({
      event: p.sourceEventType,
      modality: p.modality,
      ...seen,
      ...(!seen.handling && targetId && { targetId }),
      ...(p.detailLevel === "full" && words && { words }),
    });
  }
  const drafts =
    step.perceptions?.perceptions ??
    commandPerceptions(
      perception,
      locked.document.state,
      step.state,
      step.events,
      request.command.commandId,
    ).perceptions;
  for (const { draft } of (drafts ?? []).slice().reverse()) {
    if (draft.type !== "PerceptionRecorded" || draft.actorId !== actorId) continue;
    const p = decodePerceptionRecorded(draft.payload);
    const source = step.events.find(
      (event) => event.eventId === p.sourceEventId && event.type === p.sourceEventType,
    )?.payload;
    let words: string | undefined;
    if (isRecord(source)) {
      if (
        p.sourceEventType === VISITOR_SPEECH &&
        typeof source.text === "string" &&
        (source.kind === "say" ||
          source.kind === "emote" ||
          (source.kind === "whisper" &&
            source.recipientActorId === actorId &&
            !source.recipientUnheard))
      )
        words = source.text;
      if (
        p.sourceEventType === "visitor.commons" &&
        isRecord(source.fact) &&
        (source.fact.action === "play" || source.fact.action === "game-ended") &&
        typeof source.fact.says === "string"
      )
        words = source.fact.says;
    }
    add(p, words);
  }
  for (const { perception, words } of stored?.get(actorId) ?? []) add(perception, words);
  return memory.slice(0, LEARNED_READ_LIMIT);
}
