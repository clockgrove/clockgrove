import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { MobilityState } from "./mobility.js";
import type { VisitorSenses } from "./visitor-senses.js";
import { decideVisitorUse, replayVisitorUse, type VisitorUseTransition } from "./visitor-use.js";
import type { VisitorMap } from "./visitors.js";

export type RefereeTransition = Omit<VisitorUseTransition, "use">;

export function replayVisitorReferee(
  state: WorldState,
  transition: Omit<RefereeTransition, "personaId" | "toolId"> &
    Partial<Pick<RefereeTransition, "toolId">>,
): WorldState {
  // The use reducer applies a recorded condition without computing strike damage.
  return replayVisitorUse(state, { ...transition, use: "strike" });
}

function proposedGrade(proposal: unknown) {
  if (
    !proposal ||
    typeof proposal !== "object" ||
    Array.isArray(proposal) ||
    !("kind" in proposal) ||
    proposal.kind !== "mark" ||
    !("grade" in proposal) ||
    !Object.hasOwn(proposal, "kind") ||
    !Object.hasOwn(proposal, "grade") ||
    Object.keys(proposal).length !== 2
  )
    return;
  const { grade } = proposal;
  if (grade === 1 || grade === 2 || grade === 3) return grade;
  return undefined;
}

export function decideVisitorReferee(
  policy: VisitorMap,
  current: MobilityState,
  visitor: {
    readonly personaId: WorldPersonaId;
    readonly spaceId: SpaceId | null;
    readonly senses: VisitorSenses;
  },
  pair: { readonly toolId: ObjectId; readonly targetId: ObjectId },
  eventId: EventId,
  proposal: unknown,
) {
  const unchanged = (reason: string) => ({ changed: false, reason, state: current.state }) as const;
  const mark = proposedGrade(proposal);
  if (!mark) return unchanged("That action has no supported effect here.");
  const { toolId, targetId } = pair;
  const limit = decideVisitorUse(policy, current, visitor, { toolId, targetId, use: "strike" });
  if (!limit.ok) return unchanged(limit.reason);
  const previous = current.state.entities.find((e) => e.objectId === targetId)?.useCondition;
  if (mark <= (previous?.mark ?? 0)) return unchanged("The existing mark is at least that strong.");
  if (mark > (limit.transition.condition.mark ?? 0))
    return unchanged("The tool cannot leave a mark that strong.");
  if (mark === 3 && limit.transition.condition.broken)
    return unchanged("A mark that deep would break the target.");
  const transition: RefereeTransition = {
    personaId: visitor.personaId,
    spaceId: limit.transition.spaceId,
    toolId,
    targetId,
    condition: { ...previous, mark, damageEventId: eventId },
  };
  return {
    changed: true,
    transition,
    state: replayVisitorReferee(current.state, transition),
  } as const;
}
