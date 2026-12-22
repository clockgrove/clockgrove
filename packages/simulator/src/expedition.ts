import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { decideVisitorAction, lookAsVisitor } from "@clockgrove/kernel";
import type { PrivateGameDefinition } from "./private-game.js";

/** Complete physical position, including the time until the next drop of oil. */
export interface ExpeditionState {
  readonly place: SpaceId;
  readonly lamp: SpaceId | "carried";
  readonly treasure: SpaceId | "carried";
  readonly lit: boolean;
  readonly oil: number;
  readonly basin: number;
  readonly seepPhase: 0 | 1;
  readonly exposure: 0 | 1 | 2;
  readonly won: boolean;
}

export type ExpeditionAction =
  | `go ${string}`
  | `take ${string}`
  | `take:${string}`
  | "light"
  | "extinguish"
  | "refill"
  | "wait";

export type ExpeditionEvent =
  | { readonly kind: "turn"; readonly action: ExpeditionAction }
  | { readonly kind: "seep"; readonly amount: 1 }
  | { readonly kind: "low"; readonly left: number }
  | { readonly kind: "out" }
  | { readonly kind: "warning"; readonly message: string }
  | { readonly kind: "death" }
  | { readonly kind: "win" };

export interface ExpeditionTurn {
  readonly state: ExpeditionState;
  readonly events: readonly ExpeditionEvent[];
}

export function bindExpedition({ policy, state }: PrivateGameDefinition, home: SpaceId) {
  const rules = policy.game?.expedition;
  if (!rules) throw new Error("Missing expedition rules");
  const { lightId, treasureId, capacity, source, goal, litWarning, darkWarning, retreat, urgent } =
    rules;
  const hazard = decodeOpaqueId(rules.hazard, "SpaceId");
  if (
    home === hazard ||
    policy.mobility ||
    policy.stateConditions ||
    policy.standingSounds ||
    policy.spaces.some((space) => space.id === "carried" || space.dark || space.lights) ||
    policy.entities.some(
      (item) =>
        item.discoverBy ||
        item.group ||
        item.irreversible ||
        item.irreversibleUses ||
        item.toolUses ||
        item.targetUses ||
        item.visitorUses,
    )
  )
    throw new Error("Expeditions require plain visitor spaces and items");
  function requireItem(space: SpaceId, id: string) {
    const look = lookAsVisitor(policy, space, state);
    const entity = look.ok && look.entities.find((entity) => entity.id === id);
    if (!entity) throw new Error(`Missing expedition item ${id} at ${space}`);
    return entity.name;
  }
  const lampName = requireItem(home, lightId);
  const treasureName = requireItem(hazard, treasureId);
  // With static passage visibility the kernel's decisions are valid for every turn.
  const routes = new Map<SpaceId, Map<ExpeditionAction, SpaceId>>();
  const approaches = new Set<SpaceId>();
  for (const space of policy.spaces) {
    const from = decodeOpaqueId(space.id, "SpaceId");
    const exits = new Map<ExpeditionAction, SpaceId>();
    for (const { name } of space.exits) {
      const move = decideVisitorAction(policy, from, { kind: "move", exit: name });
      if (!move.ok) continue;
      exits.set(`go ${name}`, move.spaceId);
      if (move.spaceId === hazard && from !== hazard) approaches.add(from);
    }
    routes.set(from, exits);
  }
  const [safe] = approaches;
  if (!safe || approaches.size !== 1 || !Array.from(routes.get(hazard)!.values()).includes(safe))
    throw new Error("The hazard needs one safe approach and a return passage");
  const drop = safe;
  const dropName = policy.spaces.find((space) => space.id === drop)!.name;
  // The text callers' take commands, by name: one world with two such names has no text form.
  const takeLamp = `take ${lampName}` as const;
  const takeTreasure = `take ${treasureName}` as const;
  /** The thing a typed `take:<id>` key names, by its id alone, or undefined for another key. */
  const typedTake = (action: ExpeditionAction) =>
    action === `take:${lightId}`
      ? lightId
      : action === `take:${treasureId}`
        ? treasureId
        : undefined;
  /** The thing a take of either form selects: a typed key by its id, a text command by its name. */
  const taken = (action: ExpeditionAction) =>
    action.startsWith("take:")
      ? typedTake(action)
      : action === takeLamp
        ? lightId
        : action === takeTreasure
          ? treasureId
          : undefined;
  /** The oil at or below which a burning light is low: a third of its capacity, rounded up. */
  const lowMark = Math.ceil(capacity / 3);
  function initial(): ExpeditionState {
    return {
      place: home,
      lamp: home,
      treasure: hazard,
      lit: false,
      oil: capacity,
      basin: 0,
      seepPhase: 0,
      exposure: 0,
      won: false,
    };
  }

  /**
   * Available visitor commands, including exits even in darkness. `typed` offers each take as its
   * typed key by id (`take:<id>`), for the structured private-game path, instead of by name.
   */
  function actions(state: ExpeditionState, typed = false): readonly ExpeditionAction[] {
    if (state.won) return [];
    const actions: ExpeditionAction[] = ["wait"];
    for (const exit of routes.get(state.place)!.keys()) actions.push(exit);
    if (state.lamp === state.place) actions.push(typed ? `take:${lightId}` : takeLamp);
    if (state.treasure === state.place && state.lit)
      actions.push(typed ? `take:${treasureId}` : takeTreasure);
    if (state.lamp === "carried") {
      if (state.lit) actions.push("extinguish");
      else if (state.oil > 0) actions.push("light");
      if (state.place === source && state.basin > 0 && state.oil < capacity) {
        actions.push("refill");
      }
    }
    return actions;
  }

  /** Preview one whole turn. An unavailable command spends no time. */
  function turn(state: ExpeditionState, action: ExpeditionAction): ExpeditionTurn | undefined {
    if (!actions(state, action.startsWith("take:")).includes(action)) return undefined;
    const next = { ...state };
    const events: ExpeditionEvent[] = [{ kind: "turn", action }];
    next.place = routes.get(state.place)!.get(action) ?? state.place;
    const item = taken(action);
    if (item === lightId) next.lamp = "carried";
    else if (item === treasureId) next.treasure = "carried";
    if (action === "light") next.lit = true;
    if (action === "extinguish") next.lit = false;
    if (action === "refill") {
      const amount = Math.min(capacity - next.oil, next.basin);
      next.oil += amount;
      next.basin -= amount;
    }
    if (next.lit) {
      next.oil--;
      next.lit = next.oil > 0;
      if (!next.lit) events.push({ kind: "out" });
      else if (next.oil <= lowMark && next.oil + 1 > lowMark)
        events.push({ kind: "low", left: next.oil });
    }
    next.seepPhase = state.seepPhase === 0 ? 1 : 0;
    if (next.seepPhase === 0 && next.basin < capacity) {
      next.basin++;
      events.push({ kind: "seep", amount: 1 });
    }

    if (next.place !== hazard) {
      next.exposure = 0;
    } else if (state.exposure === 2) {
      if (next.lamp === "carried") next.lamp = drop;
      if (next.treasure === "carried") next.treasure = drop;
      next.lit = false;
      next.place = home;
      next.exposure = 0;
      events.push({ kind: "death" });
    } else {
      next.exposure = state.exposure === 0 ? 1 : 2;
      const sign = next.lit ? litWarning : darkWarning;
      const danger = next.exposure === 1 ? retreat : urgent;
      events.push({ kind: "warning", message: `${sign} ${danger}` });
    }
    if (next.place === home && next.treasure === "carried") {
      next.won = true;
      events.push({ kind: "win" });
    }
    return { state: next, events };
  }

  /** A command's text form for the record: a typed take key as the text command it stands for. */
  function spoken(action: ExpeditionAction): ExpeditionAction {
    const item = typedTake(action);
    return item === lightId ? takeLamp : item === treasureId ? takeTreasure : action;
  }

  return { initial, actions, turn, goal, dropName, takeLamp, takeTreasure, spoken };
}
