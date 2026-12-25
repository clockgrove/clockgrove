import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type PhysicsState,
  type UseCondition,
  validateWorldState,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import type { VisitorSenses } from "./knowledge.js";
import type { ObjectUse, VisitorMap } from "./map.js";
import type { MobilityState } from "./possessions.js";
import { visitorConditionDenial, visitorTargetDenial } from "./reach.js";
import { visitorConditionsOf, visitorItemById } from "./things.js";

export interface VisitorUseTransition {
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly toolId: ObjectId;
  readonly targetId: ObjectId;
  readonly use: ObjectUse;
  readonly condition: UseCondition;
}

/** What a visitor does to a character or an animal with a thing they hold. */
export const TENDING_USES = ["show", "feed", "lead", "unlead", "bind"] as const;
export type TendingUse = (typeof TENDING_USES)[number];

/** A recorded use's effects: on its target, and on the thing used when that was used up. */
export interface RecordedUse {
  readonly spaceId: SpaceId;
  readonly use?: ObjectUse | TendingUse;
  readonly toolId?: ObjectId;
  readonly targetId: ObjectId;
  /** The target's condition after it; absent when nothing marks it any more. */
  readonly condition?: UseCondition;
  readonly toolCondition?: UseCondition;
}

function hardness(material: string) {
  return material === "steel" ? 2 : material === "glass" ? 0 : 1;
}

function settle(
  use: ObjectUse,
  tool: PhysicsState,
  target: PhysicsState,
  previous?: UseCondition,
  eventId?: EventId,
): { condition: UseCondition; grade?: 1 | 2 | 3 } {
  if (use === "open") return { condition: { ...previous, opened: true } };
  if (use === "consume") return { condition: { ...previous, consumed: true } };
  // Gameplay bands and force grades are defined in docs/protocols/visitor-anchors.md.
  const weight = tool.mass < 250 ? 1 : tool.mass < 750 ? 2 : 3;
  const force =
    weight + hardness(tool.material) - hardness(target.material) - (use === "pry" ? 1 : 0);
  const mark = force >= 3 ? 3 : force >= 2 ? 2 : 1;
  const broken = target.breakable && force >= 3;
  if (previous?.mark && previous.mark >= mark && !broken)
    return { condition: previous, grade: mark };
  // A deeper wound is an open one again.
  const { damageEventId: _previousCause, bound: _bound, ...condition } = previous ?? {};
  return {
    grade: mark,
    condition: {
      ...condition,
      mark,
      ...(broken ? { broken: true } : {}),
      ...(eventId && { damageEventId: eventId }),
    },
  };
}

export function describeUseCondition(condition?: UseCondition): string {
  if (!condition) return "";
  const grades = { 1: "light", 2: "moderate", 3: "deep" };
  let text = condition.mark ? ` It bears a ${grades[condition.mark]} mark.` : "";
  if (condition.opened) text += " It has been opened.";
  if (condition.broken) text += " It is broken.";
  if (condition.consumed) text += " It has been consumed.";
  if (condition.bound) text += " The wound is bound.";
  if (condition.lead) text += " It is on a lead.";
  return text;
}

/** Replay the recorded condition without consulting current policy or recomputing force. */
export function replayVisitorUse(state: WorldState, transition: RecordedUse): WorldState {
  const index = state.entities.findIndex(({ objectId }) => objectId === transition.targetId);
  const target = state.entities[index];
  if (!target || target.spaceId !== transition.spaceId)
    throw new Error("Missing visitor use target in recorded space.");
  const entities = [...state.entities];
  const conditioned = ({ useCondition: _before, ...thing }: WorldEntity, after?: UseCondition) =>
    after ? { ...thing, useCondition: after } : thing;
  entities[index] = conditioned(target, transition.condition);
  if (transition.toolCondition) {
    const tool = state.entities.findIndex(({ objectId }) => objectId === transition.toolId);
    if (tool < 0) throw new Error("Missing the thing a visitor used up.");
    entities[tool] = conditioned(entities[tool]!, transition.toolCondition);
  }
  const next = { ...state, entities };
  validateWorldState(next);
  return next;
}

export function visitorUseLimit(
  policy: VisitorMap,
  current: MobilityState,
  visitor: {
    readonly personaId: WorldPersonaId;
    readonly spaceId: SpaceId | null;
    readonly senses?: VisitorSenses;
  },
  action: { readonly toolId: ObjectId; readonly targetId: ObjectId; readonly use: string },
  eventId?: EventId,
) {
  const { state, possessions } = current;
  const { personaId, spaceId, senses } = visitor;
  const { toolId, targetId, use } = action;
  const refuse = <C extends string>(code: C, reason: string) =>
    ({ ok: false, code, reason }) as const;
  if (!spaceId) return refuse("not-joined", "Join as a visitor first.");
  const space = policy.spaces.find(({ id }) => id === spaceId);
  if (!space || space.denyEntry !== undefined)
    return refuse("entry-denied", space?.denyEntry ?? "This space is unavailable to visitors.");
  for (const id of [toolId, targetId]) {
    const denial = visitorTargetDenial(policy, state, spaceId, id, senses && { personaId, senses });
    if (denial) return denial;
  }
  if (use !== "strike" && use !== "pry" && use !== "open" && use !== "consume")
    return refuse("unknown-use", "That use is not supported.");
  if (toolId === targetId) return refuse("same-object", "Choose a different target.");
  const local = (entity: WorldEntity) =>
    entity.spaceId === spaceId &&
    !entity.containment?.containerId &&
    (!entity.lifecycle || entity.lifecycle.status === "active");
  const tool = state.entities.find(({ objectId }) => objectId === toolId);
  const held = possessions.find(({ objectId }) => objectId === toolId)?.holder;
  const toolPolicy = visitorItemById(policy, toolId);
  if (
    !tool ||
    !toolPolicy ||
    !local(tool) ||
    (held && (held.kind !== "persona" || held.personaId !== personaId))
  )
    return refuse("tool-unreachable", "You need to carry the tool or have it within reach.");
  const target = state.entities.find(({ objectId }) => objectId === targetId);
  const targetPolicy = visitorItemById(policy, targetId);
  if (
    !target ||
    !targetPolicy ||
    !local(target) ||
    possessions.some(({ objectId }) => objectId === targetId)
  )
    return refuse("target-unreachable", "Choose a loose target in this space.");
  if (!toolPolicy.toolUses?.includes(use))
    return refuse("tool-unsupported", "The tool does not support that use.");
  if (!targetPolicy.targetUses?.includes(use))
    return refuse("target-unsupported", "The target does not support that use.");
  if (!targetPolicy.visitorUses?.includes(use))
    return refuse("policy-denied", "Visitors may not use the target that way.");
  if (!tool.physics || !target.physics)
    return refuse("missing-physics", "Both objects need physical properties.");
  if ([tool, target].some(({ useCondition }) => useCondition?.broken || useCondition?.consumed))
    return refuse("unusable", "Broken or consumed objects cannot be used.");
  if (use === "open" && target.useCondition?.opened)
    return refuse("already-opened", "The target has already been opened.");
  const { condition, grade } = settle(
    use,
    tool.physics,
    target.physics,
    target.useCondition,
    eventId,
  );
  const transition: VisitorUseTransition = {
    personaId,
    spaceId,
    toolId,
    targetId,
    use,
    condition,
  };
  return { ok: true, transition, grade, previous: target.useCondition } as const;
}

export function visitorUseDenial(
  policy: VisitorMap,
  state: WorldState,
  senses: VisitorSenses | undefined,
  previous: UseCondition | undefined,
  transition: Pick<VisitorUseTransition, "targetId" | "spaceId" | "use" | "condition">,
) {
  const { targetId, spaceId, use, condition } = transition;
  for (const rule of visitorConditionsOf(policy, targetId)) {
    if (rule.state === "found") continue;
    const field = rule.state === "marked" ? "mark" : rule.state;
    if (condition[field] === previous?.[field]) continue;
    const denial = visitorConditionDenial(policy, state, spaceId, senses, rule, use);
    if (denial) return denial;
  }
  return undefined;
}
