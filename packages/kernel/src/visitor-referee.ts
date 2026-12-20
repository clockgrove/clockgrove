import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  applyLifecycleDeath,
  type LifecyclePolicy,
  lifecycleForKind,
  type WorldState,
} from "@clockgrove/domain";
import type { MobilityState } from "./mobility.js";
import type { VisitorSenses } from "./visitor-senses.js";
import { decideVisitorUse, replayVisitorUse, type VisitorUseTransition } from "./visitor-use.js";
import type { VisitorMap } from "./visitors.js";

export type RefereeTransition = Omit<VisitorUseTransition, "use"> & { readonly killed?: true };

type RecordedTransition = Omit<RefereeTransition, "personaId" | "toolId"> &
  Partial<Pick<RefereeTransition, "toolId">>;

export function replayVisitorRefereeStrike(
  state: WorldState,
  transition: RecordedTransition,
): WorldState {
  // The use reducer applies a recorded condition without computing strike damage.
  const next = replayVisitorUse(state, { ...transition, use: "strike" });
  if (!transition.killed) return next;
  const wellbeing = next.wellbeing;
  if (!wellbeing?.entries.some((e) => e.objectId === transition.targetId))
    throw new Error("Missing wellbeing for recorded referee death.");
  return {
    ...next,
    wellbeing: {
      entries: wellbeing.entries.map((entry) =>
        entry.objectId === transition.targetId
          ? { ...entry, health: 0, healthRemainder: 0n }
          : entry,
      ),
    },
  };
}

export function replayVisitorReferee(
  state: WorldState,
  transition: RecordedTransition,
): WorldState {
  const next = replayVisitorRefereeStrike(state, transition);
  if (!transition.killed) return next;
  return applyLifecycleDeath(next, {
    objectId: transition.targetId,
    cause: "health",
    health: 0,
  });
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
  lifecycle?: LifecyclePolicy,
) {
  const unchanged = (reason: string) => ({ changed: false, reason, state: current.state }) as const;
  const destructive =
    proposal &&
    typeof proposal === "object" &&
    !Array.isArray(proposal) &&
    "kind" in proposal &&
    Object.hasOwn(proposal, "kind") &&
    Object.keys(proposal).length === 1 &&
    (proposal.kind === "destroy" || proposal.kind === "kill")
      ? proposal.kind
      : undefined;
  const mark = destructive ? 3 : proposedGrade(proposal);
  if (!mark) return unchanged("That action has no supported effect here.");
  const { toolId, targetId } = pair;
  const limit = decideVisitorUse(policy, current, visitor, { toolId, targetId, use: "strike" });
  if (!limit.ok) return unchanged(limit.reason);
  const target = current.state.entities.find((e) => e.objectId === targetId);
  const previous = target?.useCondition;
  if (destructive === "destroy" && (!limit.transition.condition.broken || target?.needs))
    return unchanged("The tool cannot break this object.");
  if (destructive === "kill") {
    const rule = policy.entities.find((e) => e.id === targetId);
    if (
      !(rule?.irreversible || rule?.irreversibleUses?.includes("strike")) ||
      !target?.needs ||
      !lifecycle ||
      !lifecycleForKind(lifecycle, target.archetypeId) ||
      (target.lifecycle !== undefined && target.lifecycle.status !== "active") ||
      target.movement?.status === "active" ||
      current.state.surfaces?.carried.some((row) => row.objectId === targetId) ||
      !current.state.lifecycle?.entries.some((e) => e.objectId === targetId && e.death === null) ||
      !current.state.wellbeing?.entries.some((e) => e.objectId === targetId)
    )
      return unchanged("This strike cannot end the target's life.");
  }
  if (!destructive && mark <= (previous?.mark ?? 0))
    return unchanged("The existing mark is at least that strong.");
  if (mark > (limit.grade ?? 0)) return unchanged("The tool cannot leave a mark that strong.");
  if (!destructive && mark === 3 && limit.transition.condition.broken)
    return unchanged("A mark that deep would break the target.");
  const transition: RefereeTransition = {
    personaId: visitor.personaId,
    spaceId: limit.transition.spaceId,
    toolId,
    targetId,
    ...(destructive === "kill" && { killed: true }),
    condition: {
      ...previous,
      mark,
      damageEventId: eventId,
      ...(destructive === "destroy" && { broken: true }),
    },
  };
  return {
    changed: true,
    transition,
    state: replayVisitorReferee(current.state, transition),
  } as const;
}
