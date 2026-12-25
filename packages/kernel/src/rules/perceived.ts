import type { CognitiveEventDraft, PerceptionRecordedPayload } from "@clockgrove/contracts";
import type { RulePerceptionTrigger, WorldEvent } from "@clockgrove/domain";
import { namesNobody } from "../cognition/deeds.js";
import type { RuleTransitionEvent } from "./evaluate.js";

/** The type of the transition event that stands for one character's perception of one event. */
export const PERCEIVED_EVENT_TYPE = "perception.recorded";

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
 * recognized, as the record keeps it.
 */
export function perceivedRuleEvents(
  perceptions: readonly CognitiveEventDraft[],
  about: (sourceEventId: string, as: PerceivedAs) => readonly string[],
): PerceivedRuleEvent[] {
  return perceptions.flatMap((draft) => {
    if (draft.type !== "PerceptionRecorded") return [];
    const perception = draft.payload as unknown as PerceptionRecordedPayload;
    if (perception.detailLevel === "none") return [];
    const { actorId, actorIds, targetId, recognizedId } = perception.perceived ?? {};
    const known = [actorId, ...(actorIds ?? []), targetId, recognizedId].flatMap((id) => id ?? []);
    const as = { characterId: draft.actorId, sense: perception.modality, actorId, targetId };
    const beside = perception.detailLevel === "full" ? about(perception.sourceEventId, as) : [];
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
        },
      },
    ];
  });
}

/** Whether a transition event is a perception the trigger waits for. */
export function perceives(trigger: RulePerceptionTrigger, event: RuleTransitionEvent): boolean {
  if (event.type !== PERCEIVED_EVENT_TYPE) return false;
  const { characterId, sense, eventType, about } = (event as PerceivedRuleEvent).payload;
  return (
    characterId === trigger.characterId &&
    sense === trigger.sense &&
    eventType === trigger.eventType &&
    (trigger.aboutId === null || about.includes(trigger.aboutId))
  );
}
