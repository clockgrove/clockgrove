import type {
  CognitiveEventDraft,
  DeedKind,
  PerceptionRecordedPayload,
} from "@clockgrove/contracts";
import type { PerceivedAct, RulePerceptionTrigger, WorldEvent } from "@clockgrove/domain";
import { namesNobody } from "../cognition/deeds.js";
import type { RuleTransitionEvent } from "./evaluate.js";

/** The type of the transition event that stands for one character's perception of one event. */
export const PERCEIVED_EVENT_TYPE = "perception.recorded";

/** One act an event did: which, and the things and whoever's they are that it was done to. */
export interface ActDone {
  readonly act: PerceivedAct | DeedKind;
  readonly about: readonly string[];
  /** It went along inside what the event moved, which only a clear sight tells. */
  readonly inside?: true;
}

/** A character's perception as the rule evaluator reads it; `eventId` is the perception's ID. */
export interface PerceivedRuleEvent extends RuleTransitionEvent {
  readonly type: typeof PERCEIVED_EVENT_TYPE;
  readonly eventId: string;
  /** The event perceived, and whoever and whatever the character knows it was about. */
  readonly sourceEventId: string;
  readonly payload: Readonly<{
    characterId: string;
    sense: string;
    eventType: string;
    about: readonly string[];
    /** The acts its sense told apart, when the event says which it did. */
    acts?: readonly Omit<ActDone, "inside">[];
  }>;
}

/** How a character took an event in, and whom and what its perception names. */
export interface PerceivedAs {
  readonly characterId: string;
  readonly sense: string;
  readonly actorId?: string | undefined;
  readonly targetId?: string | undefined;
}

/**
 * What a world event was about besides the actor and target a perception of it records. One whose
 * perception names nothing it was done to, or by such a sense only itself, knows no more of it.
 */
export function kernelEventAbout(
  event: WorldEvent,
  { characterId, sense, actorId, targetId }: PerceivedAs,
): readonly string[] {
  if (targetId === undefined && actorId !== characterId) return [];
  if (targetId === characterId && actorId !== characterId && namesNobody(sense)) return [];
  switch (event.type) {
    // Its target is the place, so the thing that was taken or put there is named beside it.
    case "belief.acted":
      return event.payload.outcome === "taken" || event.payload.outcome === "put"
        ? [event.payload.objectId]
        : [];
    // Units go between amounts, so each one they came from or went to is named.
    case "amount.divided":
      return [event.payload.objectId];
    case "amount.joined":
      return [event.payload.fromObjectId];
    case "amount.made":
      return event.payload.used.map(({ objectId }) => objectId);
    default:
      return [];
  }
}

/**
 * What a character's rules may answer among `perceptions`: only what it took in, so nothing it missed
 * for want of attention. What it took in whole is about the actor and target its record names and
 * everything `about` lets it know of the event besides; of a reduced perception it knows only the source it
 * recognized, as the record keeps it. Of the `acts` an event did only sight tells which they were, and a
 * reduced one not what they were done to.
 */
export function perceivedRuleEvents(
  perceptions: readonly CognitiveEventDraft[],
  about: (sourceEventId: string, as: PerceivedAs) => readonly string[],
  acts: (sourceEventId: string) => readonly ActDone[] = () => [],
): PerceivedRuleEvent[] {
  return perceptions.flatMap((draft) => {
    if (draft.type !== "PerceptionRecorded") return [];
    const perception = draft.payload as unknown as PerceptionRecordedPayload;
    if (perception.detailLevel === "none") return [];
    const { actorId, actorIds, targetId, recognizedId } = perception.perceived ?? {};
    const known = [actorId, ...(actorIds ?? []), targetId, recognizedId].flatMap((id) => id ?? []);
    const as = { characterId: draft.actorId, sense: perception.modality, actorId, targetId };
    const full = perception.detailLevel === "full";
    const beside = full ? about(perception.sourceEventId, as) : [];
    const told = (perception.modality === "sight" ? acts(perception.sourceEventId) : []).flatMap(
      ({ act, about: done, inside }) =>
        full ? { act, about: done } : inside ? [] : { act, about: [] },
    );
    return [
      {
        type: PERCEIVED_EVENT_TYPE,
        schemaVersion: 1,
        simulationTime: draft.simulationTime,
        eventId: perception.perceptionId,
        sourceEventId: perception.sourceEventId,
        payload: {
          characterId: draft.actorId,
          sense: perception.modality,
          eventType: perception.sourceEventType,
          about: [...new Set([...known, ...beside])],
          ...(told.length > 0 && { acts: told }),
        },
      },
    ];
  });
}

/** Whether a transition event is a perception the trigger waits for. */
export function perceives(trigger: RulePerceptionTrigger, event: RuleTransitionEvent): boolean {
  if (event.type !== PERCEIVED_EVENT_TYPE) return false;
  const { characterId, sense, eventType, about, acts = [] } = (event as PerceivedRuleEvent).payload;
  const { act, aboutId } = trigger;
  const names = (known: readonly string[]) => aboutId === null || known.includes(aboutId);
  return (
    characterId === trigger.characterId &&
    sense === trigger.sense &&
    eventType === trigger.eventType &&
    (act === undefined ? names(about) : acts.some((done) => done.act === act && names(done.about)))
  );
}
