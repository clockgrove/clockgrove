import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  amountKind,
  deriveComfort,
  type UseCondition,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { worldContinuousAt } from "../../world/continuous.js";
import { takesLast, useTakes } from "../amounts.js";
import { isCharacter, personName, promisedDenial } from "../characters.js";
import {
  type RecordedUse,
  replayVisitorUse,
  type TendingUse,
  visitorUseDenial,
} from "../effects.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorSenses } from "../knowledge.js";
import { bodyKind, type CarryingMap, visitorFact } from "../loads.js";
import type { MobilityState } from "../possessions.js";
import { visitorTargetDenial } from "../reach.js";
import { visitorItemById } from "../things.js";

type FedType = "needs.changed" | "wellbeing.integrated" | "needs.relieved" | "comfort.changed";

/** What feeding someone did to them, as the world's own events tell it. */
export type FedEvent = {
  readonly [Type in FedType]: {
    readonly type: Type;
    readonly payload: Extract<WorldEvent, { type: Type }>["payload"];
  };
}[FedType];

/** Decision: food whose `feeds` the pack leaves out takes a fifth of the longest hunger away. */
export const PLAIN_FEEDS = 2_000;

/**
 * What has been done until now to those of `ids` who have needs, by the cover each is under. An act
 * that takes them from it settles this, so time spent there is not counted under what comes next.
 */
export function neededUntilNow(
  state: WorldState,
  behavior: WorldBehaviorPolicy,
  ids: ReadonlySet<string>,
): FedEvent[] {
  if (!state.entities.some(({ objectId, needs }) => needs && ids.has(objectId))) return [];
  const integratedAt = state.simulationTime;
  const now = worldContinuousAt(state, behavior, integratedAt, ids);
  return [
    ...now.needs.map(
      ({ objectId, needs }): FedEvent => ({
        type: "needs.changed",
        payload: { objectId, ...needs },
      }),
    ),
    ...now.wellbeing.map(
      (well): FedEvent => ({ type: "wellbeing.integrated", payload: { ...well, integratedAt } }),
    ),
  ];
}

/** The eater's needs brought to now, then the food's relief, as an arrival at food records it. */
function fed(
  state: WorldState,
  behavior: WorldBehaviorPolicy,
  eater: WorldEntity,
  foodId: ObjectId,
  feeds: number,
): FedEvent[] | undefined {
  if (!eater.needs) return [];
  const { objectId } = eater;
  const at = state.simulationTime;
  const now = worldContinuousAt(state, behavior, at, new Set([objectId]));
  const needs = now.needs[0]!.needs;
  if (needs.hunger === 0) return undefined;
  const value = Math.max(0, needs.hunger - feeds);
  const events: FedEvent[] = [{ type: "needs.changed", payload: { objectId, ...needs } }];
  const entry = state.wellbeing?.entries.find((each) => each.objectId === objectId);
  const well = now.wellbeing[0];
  if (well) events.push({ type: "wellbeing.integrated", payload: { ...well, integratedAt: at } });
  events.push({
    type: "needs.relieved",
    payload: {
      objectId,
      need: "hunger",
      sourceObjectId: foodId,
      quantity: 1,
      value,
      planId: `fed:${foodId}`,
    },
  });
  if (well && entry && behavior.environment && behavior.wellbeing) {
    const { comfort, causes } = deriveComfort(behavior.environment, behavior.wellbeing, {
      hunger: value,
      thirst: well.thirst,
      wetness: needs.wetness,
    });
    if (comfort !== entry.comfort)
      events.push({ type: "comfort.changed", payload: { objectId, comfort, causes } });
  }
  return events;
}

/**
 * Decides showing a held thing to a character or an animal, or feeding, leading or bandaging them
 * with it. What each does is read from the thing's facts and the body's, so nothing is written for
 * one creature: a dog that eats meat and comes on a lead is a kind of body that does.
 */
export function decideVisitorTending(
  policy: CarryingMap,
  behavior: WorldBehaviorPolicy,
  { state, possessions }: MobilityState,
  visitor: {
    readonly personaId: WorldPersonaId;
    readonly spaceId: SpaceId;
    readonly senses?: VisitorSenses;
  },
  action: { readonly toolId: ObjectId; readonly targetId: ObjectId; readonly use: TendingUse },
) {
  const { personaId, spaceId, senses } = visitor;
  const { toolId, targetId, use } = action;
  const refuse = <C extends string>(code: C, reason: string) =>
    ({ ok: false, code, reason }) as const;
  for (const id of [toolId, targetId]) {
    const denial = visitorTargetDenial(policy, state, spaceId, id, senses && { personaId, senses });
    if (denial) return denial;
  }
  const target = state.entities.find(({ objectId }) => objectId === targetId);
  if (
    !target ||
    target.spaceId !== spaceId ||
    !visitorItemById(policy, targetId) ||
    !isCharacter(target)
  )
    return refuse("target-unreachable", "Choose a character or an animal here.");
  const who = personName(policy, targetId);
  const was = target.useCondition;
  const settled = (
    condition: UseCondition | undefined,
    used: Pick<RecordedUse, "toolCondition" | "toolLost"> = {},
    events: readonly FedEvent[] = [],
  ) => {
    const transition = {
      spaceId,
      toolId,
      targetId,
      use,
      ...(condition && { condition }),
      ...used,
    } as const;
    return { ok: true, transition, events, state: replayVisitorUse(state, transition) } as const;
  };
  if (use === "unlead") {
    if (was?.lead !== toolId) return refuse("not-led", `${who} is not on that lead.`);
    const { lead: _lead, ...rest } = was;
    return settled(Object.keys(rest).length ? rest : undefined);
  }
  const tool = state.entities.find(({ objectId }) => objectId === toolId);
  const holder = possessions.find(({ objectId }) => objectId === toolId)?.holder;
  if (!tool || holder?.kind !== "persona" || holder.personaId !== personaId)
    return refuse("tool-unreachable", "You need to hold it first.");
  if (use === "show") return settled(was);
  if (tool.useCondition?.broken || tool.useCondition?.consumed)
    return refuse("unusable", "Broken or consumed objects cannot be used.");
  const kind = bodyKind(target);
  // A part an act made of an amount has no facts of its own, only what its kind declares.
  const amount = amountKind(policy, tool.resource?.kind);
  const says = (fact: "food" | "feeds" | "serves") =>
    visitorFact(policy, toolId, fact) ?? amount?.[fact];
  if (amount && tool.resource!.quantity === 0) return refuse("unusable", "There is none left.");
  const toolLost = useTakes(policy, "consume", tool);
  const consumed = { ...tool.useCondition, consumed: true as const };
  const usedUp = {
    ...(toolLost && { toolLost }),
    ...((!toolLost || takesLast(tool, toolLost)) && { toolCondition: consumed }),
  };
  // Food eaten and a bandage bound on are consumed, under whatever the pack asks of that; of an
  // amount, one is.
  const spent = () =>
    visitorUseDenial(policy, state, senses, tool.useCondition, {
      targetId: toolId,
      spaceId,
      use: "consume",
      ...(toolLost ? { lost: toolLost } : { condition: consumed }),
    });
  if (use === "feed") {
    const food = says("food");
    if (typeof food !== "string") return refuse("tool-unsupported", "That is not food.");
    const eats = visitorFact(policy, kind, "eats");
    if (!Array.isArray(eats) || !eats.includes(food))
      return refuse("declined", `${who} does not eat ${food}.`);
    const feeds = says("feeds");
    const events = fed(
      state,
      behavior,
      target,
      toolId,
      typeof feeds === "number" ? feeds : PLAIN_FEEDS,
    );
    if (!events) return refuse("declined", `${who} is not hungry.`);
    const kept = spent();
    if (kept) return kept;
    return settled(was, usedUp, events);
  }
  const serves = says("serves");
  if (use === "lead") {
    if (serves !== "lead") return refuse("tool-unsupported", "That will not serve as a lead.");
    // One amount can go into another, or be used up, and whoever was on it could not be let off.
    if (amount) return refuse("tool-unsupported", "One of many will not serve as a lead.");
    if (was?.lead) return refuse("already-led", `${who} is on a lead already.`);
    if (state.entities.some(({ useCondition }) => useCondition?.lead === toolId))
      return refuse("unusable", "That lead is on another already.");
    if (visitorFact(policy, kind, "led") !== "comes")
      return refuse("declined", `${who} will not come on a lead.`);
    const promised = promisedDenial(policy, state, targetId);
    if (promised) return refuse("declined", promised);
    return settled({ ...was, lead: toolId });
  }
  if (serves !== "bandage") return refuse("tool-unsupported", "That will not bind a wound.");
  if (!was?.mark) return refuse("no-wound", `${who} has no wound to bind.`);
  if (was.bound) return refuse("already-bound", `${who} has that wound bound already.`);
  return spent() ?? settled({ ...was, bound: true }, usedUp);
}

declare module "../family.js" {
  interface VisitorFamilies {
    tending: true;
  }
}

export const tendingFamily: VisitorFamily<"tending"> = {
  id: "tending",
  lengths: { show: 0, feed: 10_000, lead: 10_000, unlead: 10_000, bind: 60_000 },
};
