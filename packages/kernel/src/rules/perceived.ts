import type { CognitiveEventDraft, PerceptionRecordedPayload } from "@clockgrove/contracts";
import { type RulePerceptionTrigger, type WorldEvent, worldEventRole } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import type { RuleTransitionEvent } from "./evaluate.js";

/** The type of the transition event that stands for one character's perception of one event. */
export const PERCEIVED_EVENT_TYPE = "perception.recorded";

/** A character's perception as the rule evaluator reads it; `eventId` is the perception's ID. */
export interface PerceivedRuleEvent extends RuleTransitionEvent {
  readonly type: typeof PERCEIVED_EVENT_TYPE;
  readonly eventId: string;
  /** The event perceived, and whoever and whatever it was about. */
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
  // Its target is the place, so the thing that was taken or put there is named beside it.
  return event.type === "belief.acted" &&
    (event.payload.outcome === "taken" || event.payload.outcome === "put")
    ? [...roles, event.payload.objectId]
    : roles;
}

/**
 * What a character's rules may answer among `perceptions`: only what it took in, so nothing it missed
 * for want of attention. A sound from the next room is recorded without its source, and a rule may
 * still name that source, as an author knows the sound of the bell; one a privacy rule keeps from
 * the character stays unnamed. `about` gives the things each perceived event is about.
 */
export function perceivedRuleEvents(
  perceptions: readonly CognitiveEventDraft[],
  policy: WorldPerceptionPolicy,
  about: (sourceEventId: string) => readonly string[],
): PerceivedRuleEvent[] {
  const access = (policy.policy.access ?? []) as readonly { observerId: string }[];
  return perceptions.flatMap((draft) => {
    if (draft.type !== "PerceptionRecorded") return [];
    const perceived = draft.payload as unknown as PerceptionRecordedPayload;
    if (perceived.detailLevel === "none") return [];
    const withheld =
      perceived.detailLevel === "reduced" &&
      access.some(({ observerId }) => observerId === draft.actorId);
    return [
      {
        type: PERCEIVED_EVENT_TYPE,
        schemaVersion: 1,
        simulationTime: draft.simulationTime,
        eventId: perceived.perceptionId,
        sourceEventId: perceived.sourceEventId,
        payload: {
          characterId: draft.actorId,
          sense: perceived.modality,
          eventType: perceived.sourceEventType,
          about: withheld ? [] : about(perceived.sourceEventId),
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
