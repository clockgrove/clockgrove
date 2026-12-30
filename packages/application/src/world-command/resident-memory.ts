import { decodePerceptionRecorded, type PerceptionRecordedPayload } from "@clockgrove/contracts";
import { commonsSettings, findEntity, guestLabel } from "@clockgrove/domain";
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
    priority?: number;
  }[]
>;

type MemoryContext = Pick<Acting, "locked" | "perception" | "request"> &
  Partial<Pick<Acting, "installed">>;

export function memoryFocus(
  acting: Pick<Acting, "request">,
  step: WorldCommandAppend,
  actorId: string,
) {
  const state = step.after?.state;
  const person = acting.request.authorityDecision?.inputs.personaId;
  const visitor = state?.visitors?.find((v) => v.personaId === person);
  const space = state && findEntity(state.entities, actorId)?.spaceId;
  const name = person && (visitor?.playerName ?? guestLabel(person));
  const people = [person && "id:" + person, name && "name:" + name].filter(
    (key): key is string => !!key,
  );
  const subjects = space ? ["space:" + space] : [];
  for (const { draft } of step.perceptions?.perceptions ?? []) {
    if (draft.type !== "PerceptionRecorded" || draft.actorId !== actorId) continue;
    const seen = decodePerceptionRecorded(draft.payload).perceived;
    if (!seen) continue;
    if (seen.handling?.thing && seen.handling.thing !== "something")
      subjects.push("thing:" + seen.handling.thing);
    else if (!seen.handling && seen.targetId && seen.targetId !== actorId)
      subjects.push("id:" + seen.targetId);
    if (subjects.length > (space ? 1 : 0)) break;
  }
  return { people, subjects };
}

/** Earlier acts in this command have no committed episode yet. Within a tier they win. */
export function residentMemory(
  acting: MemoryContext,
  step: WorldCommandAppend,
  actorId: string,
  stored?: CharacterMemory,
) {
  const { locked, perception, request } = acting;
  // Public decisions are current knowledge. Only pack words enter the bounded model context.
  const settings = commonsSettings(acting.installed?.policy.commons, step.after?.state.commons).map(
    ({ name, label }) => ({ setting: name, option: label }),
  );
  if (!perception || !step.state || !perception.policy.actors.includes(actorId)) return settings;
  const { people, subjects } = memoryFocus(acting, step, actorId);
  const memory: object[][] = [[], [], []];
  function add(p: PerceptionRecordedPayload, words?: string, priority?: number) {
    if (!p.perceived || p.provenance.ownerActorId !== actorId) return;
    // A handling label can be less specific than the underlying target.
    const { targetId, ...seen } = p.perceived;
    const keys = [
      ...[seen.actorId, seen.recognizedId, ...(seen.actorIds ?? []), !seen.handling && targetId]
        .filter(Boolean)
        .map((id) => "id:" + id),
      ...[seen.handling?.name, seen.handling?.recipient, seen.passage?.name]
        .filter((name) => name && name !== "someone" && name !== "a visitor")
        .map((name) => "name:" + name),
      ...[seen.handling?.thing, seen.handling?.tool, seen.handling?.container]
        .filter(Boolean)
        .map((thing) => "thing:" + thing),
      "space:" + seen.spaceId,
    ];
    const tier =
      priority ??
      (keys.some((k) => people.includes(k)) ? 0 : keys.some((k) => subjects.includes(k)) ? 1 : 2);
    const bucket = memory[tier]!;
    if (bucket.length >= LEARNED_READ_LIMIT) return;
    bucket.push({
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
  const events = new Map(step.events.map((event) => [String(event.eventId), event]));
  for (const { draft } of (drafts ?? []).slice().reverse()) {
    if (memory[0]!.length >= LEARNED_READ_LIMIT) break;
    if (draft.type !== "PerceptionRecorded" || draft.actorId !== actorId) continue;
    const p = decodePerceptionRecorded(draft.payload);
    const event = events.get(p.sourceEventId);
    const source = event?.type === p.sourceEventType ? event.payload : undefined;
    let words: string | undefined;
    if (isRecord(source)) {
      if (
        p.sourceEventType === VISITOR_SPEECH &&
        typeof source.text === "string" &&
        (source.speakerActorId === actorId ||
          ((source.kind === "say" || source.kind === "emote") &&
            Array.isArray(source.witnesses) &&
            source.witnesses.includes(actorId)) ||
          (source.kind === "whisper" &&
            source.recipientActorId === actorId &&
            !source.recipientUnheard))
      )
        words = source.text;
      if (
        p.sourceEventType === "visitor.media" &&
        !("mediaId" in source) &&
        typeof source.text === "string"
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
    const recognized =
      p.detailLevel === "full" &&
      event?.privacyClass === "public_scene" &&
      isRecord(source) &&
      (((event.type === VISITOR_SPEECH || event.type === "visitor.quiet") &&
        isRecord(source.dialogue) &&
        Array.isArray(source.dialogue.seen) &&
        source.dialogue.seen.includes(actorId)) ||
        (event.type === "visitor.sound" &&
          Array.isArray(source.saw) &&
          source.saw.includes(actorId)));
    add(
      p,
      words,
      recognized && people.includes("id:" + event.attribution.personaId) ? 0 : undefined,
    );
  }
  for (const { perception, words, priority } of stored?.get(actorId) ?? [])
    add(perception, words, priority);
  return [...settings, ...memory.flat().slice(0, LEARNED_READ_LIMIT)];
}
