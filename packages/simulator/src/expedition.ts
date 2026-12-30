import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { decideVisitorAction, lookAsVisitor } from "@clockgrove/kernel";
import { called } from "./cave-commands.js";
import type { ElementChange, Elements, FireCue, Where } from "./elements.js";
import {
  inertRefusal,
  type PlayedAct,
  type PlayedReach,
  placeFacts,
  playedAct,
  playedElements,
} from "./played-elements.js";
import type { PrivateGameDefinition, Refusal } from "./private-game.js";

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
  /** What the things are made of now, when the pack sorts any material; a search carries none. */
  readonly elements?: Elements;
}

export type ExpeditionAction =
  | `go ${string}`
  | `take ${string}`
  | `take:${string}`
  | "light"
  | "extinguish"
  | "refill"
  | "wait"
  /** A `playedKey`: a turn like `wait`, with a carried thing held or poured in it. */
  | `hold ${string}`
  | `pour ${string}`;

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
  /** What caught, went out, burned away, poured or spilled on this turn. */
  readonly matter?: readonly ElementChange[];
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
    const look = lookAsVisitor(policy, space, state, [], "public");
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
      const move = decideVisitorAction(policy, from, { kind: "move", exit: name }, "map-only");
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
  const thing = (id: string) => {
    const entity = policy.entities.find((item) => item.id === id);
    return entity ? called(entity) : "that thing";
  };
  const elementsOf = playedElements(
    { policy, state },
    {
      played: [lightId, treasureId],
      // The light burns the fuel the expedition measures, which no pour changes.
      measured: [lightId],
      bodies: new Set((policy.game?.characters ?? []).map(({ id }) => id)),
      called: thing,
    },
  );
  /** The world with what a container burned to ash held lying loose. */
  function world({ elements }: ExpeditionState): typeof state {
    const ash = (id: string | undefined) => id !== undefined && elements?.things[id]?.ash === true;
    if (!state.entities.some((entity) => ash(entity.containment?.containerId))) return state;
    return {
      ...state,
      entities: state.entities.map((entity) => {
        if (!entity.containment || !ash(entity.containment.containerId)) return entity;
        const { containerId: _, ...loose } = entity.containment;
        return { ...entity, containment: loose };
      }),
    };
  }
  function whereabouts(s: ExpeditionState): ReadonlyMap<string, Where> {
    const moved = new Map<string, SpaceId | "carried">([
      [lightId, s.lamp],
      [treasureId, s.treasure],
    ]);
    return new Map(
      world(s).entities.map(({ objectId, spaceId, containment }): [string, Where] => {
        const at = moved.get(objectId);
        if (at === "carried") return [objectId, { spaceId: s.place, holder: "visitor" }];
        if (at !== undefined) return [objectId, { spaceId: at }];
        const container = containment?.containerId;
        return [objectId, { spaceId, ...(container !== undefined && { container }) }];
      }),
    );
  }
  /** The things lying in view at the visitor's place. */
  function near(s: ExpeditionState): readonly string[] {
    const look = lookAsVisitor(policy, s.place, world(s), [], "public");
    const fixtures = look.ok ? look.entities.map(({ id }) => id as string) : [];
    return [
      ...fixtures.filter((id) => id !== lightId && id !== treasureId),
      ...(s.lamp === s.place ? [lightId] : []),
      ...(s.treasure === s.place ? [treasureId] : []),
    ];
  }
  function reachOf(s: ExpeditionState): PlayedReach {
    const carried = [
      ...(s.lamp === "carried" ? [lightId] : []),
      ...(s.treasure === "carried" ? [treasureId] : []),
    ];
    return {
      spaceId: s.place,
      carried,
      near: near(s),
      ...(s.lit && s.lamp === "carried" && { lit: lightId }),
    };
  }
  /** Why the visitor cannot pour or hold so now, or undefined when they can. */
  function elementRefusal(
    s: ExpeditionState,
    act: Exclude<PlayedAct, { kind: "restore" }>,
  ): Refusal | undefined {
    const reach = reachOf(s);
    return elementsOf && s.elements
      ? elementsOf.refusal(s.elements, whereabouts(s), reach, act)
      : inertRefusal(reach, act, thing);
  }
  /** What the senses reach of the elements at the visitor's place, always in daylight. */
  function facts(s: ExpeditionState) {
    if (!elementsOf || !s.elements) return placeFacts({ policy, state }, s.place, true);
    const { spaceId, carried, near } = reachOf(s);
    return elementsOf.facts(s.elements, spaceId, true, [...near, ...carried]);
  }
  /** The fire cues that begin for the visitor between two states, or as they come to one. */
  function cues(before: ExpeditionState | undefined, after: ExpeditionState): FireCue[] {
    const side = (s: ExpeditionState | undefined) =>
      s?.elements && { elements: s.elements, where: whereabouts(s), spaceId: s.place };
    const now = side(after);
    return elementsOf && now ? elementsOf.cues(side(before), now) : [];
  }
  /** The start as the searches see it: the elements move no item, so no position tells them. */
  function plain(): ExpeditionState {
    const { elements: _, ...start } = initial();
    return start;
  }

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
      ...(elementsOf && { elements: elementsOf.start }),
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

  /** The pour or hold a command names, when the visitor can do it now. */
  function tending(state: ExpeditionState, action: string) {
    const act = state.won ? undefined : playedAct(action);
    return act && act.kind !== "restore" && !elementRefusal(state, act) ? act : undefined;
  }

  /** Preview one whole turn of the visitor `by`. An unavailable command spends no time. */
  function turn(
    state: ExpeditionState,
    action: ExpeditionAction,
    by = "visitor",
  ): ExpeditionTurn | undefined {
    const act = tending(state, action);
    if (!act && !actions(state, action.startsWith("take:")).includes(action)) return undefined;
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
    if (!elementsOf || !state.elements) return { state: next, events };
    const { elements, matter } = elementsOf.turn(state.elements, {
      was: whereabouts(state),
      where: whereabouts(next),
      actor: by,
      reach: reachOf(state),
      ...(act && { act }),
    });
    return { state: { ...next, elements }, events, ...(matter.length && { matter }) };
  }

  /** A command's text form for the record: a typed take key as the text command it stands for. */
  function spoken(action: ExpeditionAction): ExpeditionAction {
    const item = typedTake(action);
    return item === lightId ? takeLamp : item === treasureId ? takeTreasure : action;
  }

  return {
    initial,
    plain,
    actions,
    tending,
    turn,
    goal,
    dropName,
    takeLamp,
    takeTreasure,
    spoken,
    world,
    elementRefusal,
    facts,
    cues,
  };
}
