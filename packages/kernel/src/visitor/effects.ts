// package-export: *

import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type AmountLoss,
  amountKind,
  type Holder,
  isBorne,
  materialRules,
  type NamedUse,
  type PhysicsState,
  personaHolder,
  spillContents,
  type UseCondition,
  validateWorldState,
  type WorldEntity,
  type WorldState,
  withResourceQuantity,
} from "@clockgrove/domain";
import { takesLast, useTakes } from "./amounts.js";
import { ashUseDenial } from "./ash.js";
import { sealed } from "./damage-matter.js";
import { knowHowDenial } from "./know-how.js";
import type { VisitorSenses } from "./knowledge.js";
import { visitorRoomSight } from "./light.js";
import { type CarryingMap, visitorFact } from "./loads.js";
import type { ObjectUse, VisitorMap } from "./map.js";
import { consentDenial } from "./owning.js";
import type { MobilityState } from "./possessions.js";
import { closedAround, holdView, visitorConditionDenial, visitorTargetDenial } from "./reach.js";
import { visitorConditionsOf, visitorItemById } from "./things.js";

export type VisitorUseTransition = {
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly toolId: ObjectId;
  readonly targetId: ObjectId;
  readonly use: ObjectUse;
} & (
  | { readonly condition: UseCondition; readonly lost?: never }
  /** What a use took of an amount, whose own condition stays as it was unless that was the last. */
  | { readonly condition?: UseCondition; readonly lost: AmountLoss }
);

/** What a visitor does to a character or an animal with a thing they hold. */
export const TENDING_USES = ["show", "feed", "lead", "unlead", "bind"] as const;
export type TendingUse = (typeof TENDING_USES)[number];

/** A recorded use's effects: on its target, and on the thing used when that was used up. */
export interface RecordedUse {
  readonly spaceId: SpaceId;
  /** `tear` and `shove` are done with the visitor's own hands, so they name no `toolId`. */
  readonly use?: string;
  readonly after?: string;
  readonly place?: true;
  readonly toolId?: ObjectId;
  readonly targetId: ObjectId;
  /** The target's condition after it; absent when nothing marks it any more. */
  readonly condition?: UseCondition;
  /** What it took of a target that comes in an amount; without a `condition`, that stays as it was. */
  readonly lost?: AmountLoss;
  readonly toolCondition?: UseCondition;
  /** What it used up of a thing that comes in an amount: with a `toolCondition`, the last of it. */
  readonly toolLost?: AmountLoss;
}

function hardness(material: string, amounts: VisitorMap["amounts"]) {
  const rules = materialRules(material, amounts);
  return rules.strikeHardness ?? rules.hardness;
}

function settle(
  amounts: VisitorMap["amounts"],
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
    weight +
    hardness(tool.material, amounts) -
    hardness(target.material, amounts) -
    (use === "pry" ? 1 : 0);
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
      ...(broken ? { broken: true, ...(previous && { was: previous }) } : {}),
      ...(eventId && { damageEventId: eventId }),
    },
  };
}

/** What was done to a thing, one entry for each change its state records. */
export function useConditions(condition: UseCondition = {}) {
  const grades = { 1: "light", 2: "moderate", 3: "deep" };
  const { mark, opened, broken, consumed, bound, lead } = condition;
  return [
    ...(mark ? [{ value: "marked", words: `It bears a ${grades[mark]} mark.` }] : []),
    ...(opened ? [{ value: "opened", words: "It has been opened." }] : []),
    ...(broken ? [{ value: "broken", words: "It is broken." }] : []),
    ...(consumed ? [{ value: "consumed", words: "It has been consumed." }] : []),
    ...(bound ? [{ value: "bound", words: "The wound is bound." }] : []),
    ...(lead ? [{ value: "led", words: "It is on a lead." }] : []),
  ];
}

export function describeUseCondition(condition?: UseCondition): string {
  return useConditions(condition)
    .map(({ words }) => ` ${words}`)
    .join("");
}

/** Replay the recorded condition without consulting current policy or recomputing force. */
export function replayVisitorUse(state: WorldState, transition: RecordedUse): WorldState {
  if (transition.place) return state;
  const index = state.entities.findIndex(({ objectId }) => objectId === transition.targetId);
  const target = state.entities[index];
  if (!target || target.spaceId !== transition.spaceId)
    throw new Error("Missing visitor use target in recorded space.");
  if (transition.use === "shove") return state;
  const entities = [...state.entities];
  const taken = (thing: WorldEntity, { kind, quantity }: AmountLoss): WorldEntity => {
    if (thing.resource?.kind !== kind || thing.resource.quantity < quantity)
      throw new Error("Missing units a recorded use took.");
    return {
      ...thing,
      resource: withResourceQuantity(thing.resource, thing.resource.quantity - quantity),
    };
  };
  const conditioned = ({ useCondition: _before, ...thing }: WorldEntity, after?: UseCondition) =>
    after ? { ...thing, useCondition: after } : thing;
  // A group that lost some keeps its own condition, such as the lead it is on.
  const used = (thing: WorldEntity, after?: UseCondition, loss?: AmountLoss) => {
    const left = loss ? taken(thing, loss) : thing;
    return loss && !after ? left : conditioned(left, after);
  };
  const { condition, lost, toolCondition, toolLost } = transition;
  entities[index] = used(target, condition, lost);
  if (toolCondition || toolLost) {
    const tool = state.entities.findIndex(({ objectId }) => objectId === transition.toolId);
    if (tool < 0) throw new Error("Missing the thing a visitor used up.");
    entities[tool] = used(entities[tool]!, toolCondition, toolLost);
  }
  let next: WorldState = { ...state, entities };
  if (condition?.broken || condition?.consumed)
    next = spillContents(next, target.objectId, target.spaceId);
  if (transition.toolId && (toolCondition?.broken || toolCondition?.consumed))
    next = spillContents(next, transition.toolId, transition.spaceId);
  validateWorldState(next);
  return next;
}

const refuse = <C extends string>(code: C, reason: string) =>
  ({ ok: false, code, reason }) as const;

function useOperands(
  policy: VisitorMap,
  current: MobilityState,
  here: { personaId: WorldPersonaId; spaceId: SpaceId; senses: VisitorSenses },
  actor: WorldPersonaId,
  toolId?: ObjectId,
  targetId?: ObjectId,
) {
  const { state, possessions } = current;
  const { spaceId } = here;
  const local = (entity: WorldEntity) =>
    entity.spaceId === spaceId &&
    !entity.containment?.containerId &&
    (!entity.lifecycle || entity.lifecycle.status === "active");
  const tool = toolId && state.entities.find(({ objectId }) => objectId === toolId);
  const held = possessions.find(({ objectId }) => objectId === toolId)?.holder;
  const toolPolicy = toolId && visitorItemById(policy, toolId);
  if (
    toolId &&
    (!tool ||
      !toolPolicy ||
      !local(tool) ||
      isBorne(state, toolId) ||
      (held && (held.kind !== "persona" || held.personaId !== actor)))
  )
    return refuse(
      "tool-unreachable",
      closedAround(policy, current, here, toolId) ??
        "You need to carry the tool or have it within reach.",
    );
  const target = targetId && state.entities.find(({ objectId }) => objectId === targetId);
  const targetPolicy = targetId && visitorItemById(policy, targetId);
  if (
    targetId &&
    (!target ||
      !targetPolicy ||
      !local(target) ||
      isBorne(state, targetId) ||
      possessions.some(({ objectId }) => objectId === targetId))
  )
    return refuse(
      "target-unreachable",
      closedAround(policy, current, here, targetId) ?? "Choose a loose target in this space.",
    );
  return { ok: true, tool, toolPolicy, held, target, targetPolicy } as const;
}

export function visitorUseLimit(
  policy: CarryingMap,
  current: MobilityState,
  visitor: {
    readonly personaId: WorldPersonaId;
    readonly spaceId: SpaceId | null;
    readonly senses: VisitorSenses;
    readonly asked?: { readonly by: WorldPersonaId };
    /** Whoever does it, when that is a character acting as a persona of its own. */
    readonly person?: Holder;
    readonly resident?: boolean;
  },
  action: { readonly toolId: ObjectId; readonly targetId: ObjectId; readonly use: string },
  eventId?: EventId,
) {
  const { state } = current;
  const { personaId, spaceId, senses } = visitor;
  const { toolId, targetId, use } = action;
  if (!spaceId) return refuse("not-joined", "Join as a visitor first.");
  const space = policy.spaces.find(({ id }) => id === spaceId);
  if (!space || space.denyEntry !== undefined)
    return refuse("entry-denied", space?.denyEntry ?? "This space is unavailable to visitors.");
  for (const id of [toolId, targetId]) {
    const denial = visitorTargetDenial(policy, state, spaceId, id, { personaId, senses });
    if (denial) return denial;
  }
  if (use !== "strike" && use !== "pry" && use !== "open" && use !== "consume")
    return refuse("unknown-use", "That use is not supported.");
  if (toolId === targetId) return refuse("same-object", "Choose a different target.");
  const here = { personaId: visitor.asked?.by ?? personaId, spaceId, senses };
  const operands = useOperands(policy, current, here, personaId, toolId, targetId);
  if (!operands.ok) return operands;
  const { tool, toolPolicy, held, target, targetPolicy } = operands;
  if (!tool || !toolPolicy || !target || !targetPolicy)
    return refuse("unknown-target", "Choose a tool and target.");
  const ash = ashUseDenial(state, toolId, targetId);
  if (ash) return ash;
  if (!toolPolicy.toolUses?.includes(use))
    return refuse("tool-unsupported", "The tool does not support that use.");
  if (!targetPolicy.targetUses?.includes(use))
    return refuse("target-unsupported", "The target does not support that use.");
  if (!targetPolicy.visitorUses?.includes(use))
    return refuse("policy-denied", "Visitors may not use the target that way.");
  if (!held && targetPolicy.heldToolUses?.includes(use))
    return refuse("tool-unreachable", "You need to hold the tool first.");
  const theirs = consentDenial(
    policy,
    state,
    { ...visitor, spaceId },
    [targetId],
    undefined,
    "damage",
  );
  if (theirs) return theirs;
  if (!tool.physics || !target.physics)
    return refuse("missing-physics", "Both objects need physical properties.");
  if ([tool, target].some(({ useCondition }) => useCondition?.broken || useCondition?.consumed))
    return refuse("unusable", "Broken or consumed objects cannot be used.");
  if (use === "open" && (policy.fastenings || state.fastenings?.bars?.length)) {
    const reason = holdView(policy, current, here).shut(targetId);
    if (reason) return refuse("inaccessible", reason);
  }
  if (use === "open" && target.useCondition?.opened)
    return refuse("already-opened", "The target has already been opened.");
  const lacking = knowHowDenial(
    policy,
    state,
    visitor.person ?? personaHolder(personaId),
    use,
    targetId,
  );
  if (lacking) return lacking;
  if ((use === "strike" || use === "pry") && targetPolicy.protected)
    return refuse("state-condition", "That condition is final.");
  const contact = (id: ObjectId, physics: PhysicsState) => {
    const material = visitorFact(policy, id, "material");
    return typeof material === "string" ? { ...physics, material } : physics;
  };
  const settled = settle(
    policy.amounts,
    use,
    contact(toolId, tool.physics),
    contact(targetId, target.physics),
    target.useCondition,
    eventId,
  );
  const lost = useTakes(policy, use, target);
  const { condition, grade } = settled;
  const transition: VisitorUseTransition = {
    personaId,
    spaceId,
    toolId,
    targetId,
    use,
    ...(lost ? { lost, ...(takesLast(target, lost) && { condition }) } : { condition }),
  };
  return { ok: true, transition, grade, previous: target.useCondition } as const;
}

export function visitorUseDenial(
  policy: VisitorMap,
  state: WorldState,
  senses: VisitorSenses,
  previous: UseCondition | undefined,
  transition: Pick<VisitorUseTransition, "targetId" | "spaceId" | "condition" | "lost"> & {
    readonly use: string;
  },
) {
  const { targetId, spaceId, use, lost } = transition;
  // What is eaten of a group is consumed, under the pack's rules for it; a blow leaves no mark on it.
  const consumed =
    lost && use !== "strike" && use !== "pry" ? ({ consumed: true } as const) : undefined;
  const condition: UseCondition | undefined = lost
    ? { ...previous, ...consumed }
    : transition.condition;
  if (
    (condition?.mark !== previous?.mark || condition?.broken !== previous?.broken) &&
    sealed(policy, targetId, "condition")
  )
    return { ok: false, code: "state-condition", reason: "That condition is final." } as const;
  for (const rule of visitorConditionsOf(policy, targetId)) {
    if (rule.state === "found" || rule.state === "picked-up") continue;
    const field = rule.state === "marked" ? "mark" : rule.state;
    if (condition?.[field] === previous?.[field]) continue;
    const denial = visitorConditionDenial(policy, state, spaceId, senses, rule, use);
    if (denial) return denial;
  }
  return undefined;
}

/** A pack grants a named use only on this target and with these tools. Its
 * journal fact is sufficient for games even when no physical change is asked for. */
export function decideNamedUse(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Parameters<typeof visitorUseLimit>[2] & { spaceId: SpaceId },
  rule: NamedUse,
  targetId: ObjectId,
  toolId?: ObjectId,
):
  | { readonly ok: false; readonly code: string; readonly reason: string }
  | {
      readonly ok: true;
      readonly transition: RecordedUse & { use: string };
      readonly state: WorldState;
    } {
  const { state } = current;
  const { spaceId, personaId, senses } = visitor;
  const place = rule.spaceId !== undefined;
  const room = policy.spaces.find((space) => space.id === spaceId);
  if (!room || room.denyEntry !== undefined)
    return refuse("entry-denied", room?.denyEntry ?? "This space is unavailable to visitors.");
  if (
    (place
      ? rule.spaceId !== spaceId || String(targetId) !== spaceId
      : rule.targetId !== targetId) ||
    !visitorRoomSight(policy, spaceId, state, senses).visible
  )
    return refuse("unknown-target", "Choose a visible target here.");
  if (rule.tools ? !toolId || !rule.tools.includes(toolId) : toolId !== undefined)
    return refuse("tool-unsupported", "That use needs a different choice of tool.");
  for (const id of [toolId, place ? undefined : targetId]) {
    if (!id) continue;
    const denial =
      visitorTargetDenial(policy, state, spaceId, id, visitor) ?? ashUseDenial(state, id);
    if (denial) return denial;
  }
  const operands = useOperands(
    policy,
    current,
    visitor,
    personaId,
    toolId,
    place ? undefined : targetId,
  );
  if (!operands.ok) return operands;
  const { tool, target, held } = operands;
  if (rule.held && !held) return refuse("tool-unreachable", "You need to hold the tool first.");
  if ([tool, target].some((item) => item?.useCondition?.broken || item?.useCondition?.consumed))
    return refuse("unusable", "Broken or consumed objects cannot be used.");
  const use = rule.name;
  const lacking = knowHowDenial(
    policy,
    state,
    visitor.person ?? personaHolder(personaId),
    use,
    targetId,
  );
  if (lacking) return lacking;
  const facts = { use, after: rule.after, spaceId, targetId, ...(toolId && { toolId }) };
  if (place) return { ok: true, transition: { ...facts, place: true }, state } as const;
  if (!target) return refuse("target-unreachable", "Choose a loose target in this space.");
  const theirs = consentDenial(policy, state, visitor, [targetId], undefined, "damage");
  if (theirs) return theirs;
  const previous = target.useCondition;
  if (
    (rule.requires === "opened" && !previous?.opened) ||
    (rule.requires === "closed" && previous?.opened) ||
    (rule.requires === "marked" && !previous?.mark)
  )
    return refuse("state-condition", "The target must be " + rule.requires + " first.");
  let condition = previous;
  let lost: AmountLoss | undefined;
  if (rule.opens) {
    if (previous?.opened) return refuse("already-opened", "The target has already been opened.");
    const reason = holdView(policy, current, visitor).shut(targetId);
    if (reason) return refuse("inaccessible", reason);
    condition = { ...previous, opened: true };
  }
  if (rule.takes) {
    const { resource } = target;
    if (
      !resource ||
      !amountKind(policy, resource.kind) ||
      resource.quantity < rule.takes ||
      target.individual !== undefined ||
      target.actor
    )
      return refuse("state-condition", "There is not enough of that amount here.");
    lost = { kind: resource.kind, quantity: rule.takes };
    condition = takesLast(target, lost) ? { ...previous, consumed: true } : undefined;
  }
  const transition = { ...facts, ...(lost && { lost }), ...(condition && { condition }) };
  const denial = visitorUseDenial(policy, state, senses, previous, transition);
  if (denial) return denial;
  return { ok: true, transition, state: replayVisitorUse(state, transition) } as const;
}
