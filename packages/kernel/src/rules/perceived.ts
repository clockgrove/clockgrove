import type { CognitiveEventDraft, PerceptionRecordedPayload } from "@clockgrove/contracts";
import { type RulePerceptionTrigger, type WorldEvent, worldEventRole } from "@clockgrove/domain";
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

/** Whoever acted and whatever was acted on in a world event. */
export function kernelEventAbout(event: WorldEvent): readonly string[] {
  const roles = (["actor", "target"] as const).flatMap((role) => worldEventRole(event, role) ?? []);
  switch (event.type) {
    // Its target is the place, so the thing that was taken or put there is named beside it.
    case "belief.acted":
      return event.payload.outcome === "taken" || event.payload.outcome === "put"
        ? [...roles, event.payload.objectId]
        : roles;
    // Units go between amounts, so each one they came from or went to is named.
    case "amount.divided":
      return [...roles, event.payload.objectId];
    case "amount.joined":
      return [...roles, event.payload.fromObjectId];
    case "amount.made":
      return [...roles, ...event.payload.used.map(({ objectId }) => objectId)];
    default:
      return roles;
  }
}

/**
 * What a character's rules may answer among `perceptions`: only what it took in, so nothing it missed
 * for want of attention. What it took in whole is about everything `about` gives of the event; of a
 * reduced perception it knows only the source it recognized, as the record keeps it.
 */
export function perceivedRuleEvents(
  perceptions: readonly CognitiveEventDraft[],
  about: (sourceEventId: string) => readonly string[],
): PerceivedRuleEvent[] {
  return perceptions.flatMap((draft) => {
    if (draft.type !== "PerceptionRecorded") return [];
    const perception = draft.payload as unknown as PerceptionRecordedPayload;
    if (perception.detailLevel === "none") return [];
    const recognized = perception.perceived?.recognizedId;
    const reduced = recognized === undefined ? [] : [recognized];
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
          about: perception.detailLevel === "full" ? about(perception.sourceEventId) : reduced,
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
