import { isBorne, type WorldState, withInside } from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";
import {
  type Brace,
  changeFastening,
  type FasteningCondition,
  forceFastening,
  holdsFast,
  livingDoor,
  thingFasteningHold,
} from "../fastenings.js";
import { type CarryingMap, visitorFact } from "../loads.js";
import { consentDenial } from "../owning.js";
import { type MobilityState, visitorInventory } from "../possessions.js";
import { type Here, resolveVisitorTarget, visitorInView } from "../reach.js";
import { visitorItemById } from "../things.js";
import { decideVisitorAction } from "../ways.js";

declare module "../family.js" {
  interface VisitorFamilies {
    fastening: true;
  }
}
export const fasteningFamily: VisitorFamily<"fastening"> = {
  id: "fastening",
  lengths: { fasten: 10_000, unfasten: 10_000, brace: 10_000, force: 60_000 },
};

export type FasteningAct =
  | { kind: "fasten" | "unfasten"; target: string }
  | { kind: "force"; target: string; toolId?: string }
  | { kind: "brace"; objectId: string; exit: string };

export interface FasteningChange {
  readonly latch?: { readonly id: string; readonly condition: FasteningCondition };
  readonly tipped?: Brace;
  readonly displaced?: readonly string[];
}

/** Apply only the effects of the recorded try, without consulting the pack again. */
export function afterFastening(state: WorldState, change: FasteningChange): WorldState {
  const { latch, displaced, tipped } = change;
  if (!latch && !displaced?.length && !tipped) return state;
  const { latches = {}, braces = [] } = state.fastenings ?? {};
  const removed = new Set(displaced);
  return {
    ...state,
    fastenings: {
      latches: latch ? { ...latches, [latch.id]: latch.condition } : latches,
      braces: [...braces.filter((b) => !removed.has(b.objectId)), ...(tipped ? [tipped] : [])],
    },
  };
}

const no = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

export function decideFastening(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  action: FasteningAct,
) {
  const { state, possessions } = current;
  const { spaceId, personaId } = visitor;
  const target = action.kind === "brace" ? action.exit : action.target;
  const door = livingDoor(policy, state, spaceId, target);
  if (door || action.kind === "brace") {
    const way = decideVisitorAction(
      policy,
      spaceId,
      { kind: "move", exit: target },
      { ...visitor, state },
    );
    if (!way.ok && way.code !== "fastened") return way;
  }
  const carried = new Set<string>(visitorInventory(possessions, personaId));
  const carries = (id: string) => carried.has(id);
  if (action.kind === "brace") {
    const found = resolveVisitorTarget(policy, current, visitor, action.objectId);
    if (!found.ok) return found;
    const id = found.objectId;
    if (policy.carrying && visitorFact(policy, id, "propulsion")) {
      const denied = consentDenial(policy, state, visitor, withInside(state, id));
      if (denied) return denied;
      if (!carries(id)) {
        const root = state.entities.find((e) => e.objectId === id);
        if (
          !root ||
          root.spaceId !== spaceId ||
          root.containment?.kind !== "object" ||
          root.containment.containerId ||
          root.heldBy ||
          possessions.some((item) => item.objectId === id) ||
          isBorne(state, id) ||
          !visitorInView(policy, current, visitor, spaceId)?.has(id) ||
          state.fastenings?.braces.some((brace) => brace.objectId === id)
        )
          return no("unavailable", "Set the carrier down here before tipping it.");
        return {
          ok: true,
          change: { tipped: { objectId: id, spaceId, exit: target } },
          outcome: "tipped",
        } as const;
      }
    }
    if (!carries(found.objectId))
      return no("not-held", "You can set only something you carry against a door.");
    return { ok: true, brace: { objectId: found.objectId, spaceId, exit: target } } as const;
  }
  const found = door ? undefined : resolveVisitorTarget(policy, current, visitor, target);
  if (found && !found.ok) return found;
  const id = found?.objectId;
  const hold =
    door ??
    (id === undefined
      ? undefined
      : thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, id));
  if (!hold) return no("not-fastened", "Nothing holds that shut.");
  if (action.kind === "force") {
    if (!holdsFast(hold)) return no("not-fastened", "Nothing holds that shut.");
    let pry = false;
    if (action.toolId !== undefined) {
      const tool = resolveVisitorTarget(policy, current, visitor, action.toolId);
      if (!tool.ok) return tool;
      if (!carries(tool.objectId)) return no("not-held", "You are not carrying that.");
      pry = visitorItemById(policy, tool.objectId)?.toolUses?.includes("pry") === true;
    }
    const denied = consentDenial(policy, state, visitor, [
      ...(id ? [id] : []),
      ...hold.own.map((b) => b.objectId),
      ...hold.far.map((b) => b.objectId),
    ]);
    if (denied) return denied;
    const result = forceFastening(hold, policy.facts ?? [], pry);
    const change: FasteningChange = result.ok
      ? {
          ...(result.fasteningId && { latch: { id: result.fasteningId, condition: "broken" } }),
          displaced: result.displaced.map((b) => b.objectId),
        }
      : {};
    return { ok: true, change, outcome: result.ok ? "forced" : "held" } as const;
  }
  const local = hold.fastening?.to ? visitorInView(policy, current, visitor, spaceId) : undefined;
  const result = changeFastening(hold, action.kind, {
    carries,
    liesHere(key) {
      const thing = local?.get(key);
      return !!thing?.loose && !thing.held;
    },
  });
  if (!result.ok)
    return no(
      result.code,
      result.code === "broken" ? "It is broken." : "The fastening will not turn that way.",
    );
  if (action.kind === "fasten" && id) {
    const denied = consentDenial(policy, state, visitor, [
      id,
      ...(hold.fastening?.to ? [hold.fastening.to] : []),
    ]);
    if (denied) return denied;
  }
  return {
    ok: true,
    change: { latch: { id: result.fasteningId, condition: result.condition } },
    outcome: result.condition,
  } as const;
}
