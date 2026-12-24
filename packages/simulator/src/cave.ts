import type { SpaceId } from "@clockgrove/contracts";
import type { LiveDecisionPoint } from "@clockgrove/kernel";
import { answer, type Corner, collect, converse, corner, type Exchange } from "./cave-choices.js";
import {
  called,
  capitalized,
  choirHints,
  normalize,
  parseCommand,
  refusal,
  yours,
} from "./cave-commands.js";
import type { ElementChange, Elements, FireCue, Where } from "./elements.js";
import {
  inertRefusal,
  type PlayedAct,
  type PlayedReach,
  placeFacts,
  playedAct,
  playedElements,
  playedKey,
} from "./played-elements.js";
import type { PrivateGameDefinition, Refusal } from "./private-game.js";

type Location = { room: string } | { holder: string } | { credit: string } | "hermit" | "tinker";

/** Item slots follow the validated policy order. Absent visitors are at home. */
export interface CaveState {
  readonly visitors: readonly { actor: string; place: string }[];
  readonly locations: readonly Location[];
  readonly lit: boolean;
  readonly opened: readonly number[];
  readonly phase: number;
  readonly homeDrops?: number;
  readonly collected: readonly string[];
  readonly won: boolean;
  /**
   * What the things are made of now, when the pack sorts any material. It moves no item and closes
   * no way, so the searches carry none and no position tells two apart by it.
   */
  readonly elements?: Elements;
  /** Things lying where a visitor who left the game held them: anyone at home can recall them, and the tinker leaves them be. */
  readonly left?: readonly string[];
}

export type CaveEvent =
  | Exchange
  | Corner
  | ReturnType<typeof answer>
  | {
      kind: "inspect";
      actorId: string;
      place: string;
      route: readonly string[];
      found: readonly string[];
    }
  | { kind: "walk"; actorId: string; place: string }
  | { kind: "deposit"; itemId: string; actor: string }
  | { kind: "recall"; itemId: string; holder?: string };

// In shared exploration, movement and conversation project to the same board
// as waiting. Only one visitor needs to wait or recall at home.
type SharedProjection = { wait: boolean; recall: boolean };

type Move = {
  action: string;
  /** The move's typed key: its kind and the ids it names, never a name. */
  key: string;
  message: string;
  reason?: string | undefined;
  move?: { actor: string; place: string };
  item?: { index: number; to: Location };
  open?: number;
  drop?: boolean;
  event?: CaveEvent;
  element?: PlayedAct;
};

export type CaveTurn =
  | {
      ok: true;
      state: CaveState;
      events: readonly CaveEvent[];
      message: string;
      /** What caught, went out, burned away, poured or spilled on this turn. */
      matter?: readonly ElementChange[];
    }
  | { ok: false; reason: string };

function replaced(locations: readonly Location[], i: number, to: Location) {
  const copy = locations.slice();
  copy[i] = to;
  return copy;
}

/** Bind only a seeded, validated cave. The host supplies identities, never command text. */
export function bindCave({ state: seed, policy }: PrivateGameDefinition, home: SpaceId) {
  const rules = policy.game?.cave;
  if (!rules || policy.entrySpaceId !== home)
    throw new Error("Expected cave rules at the visitor entry");
  const {
    items,
    guards,
    lightId,
    treasures,
    decisions: { tinker, hermit },
    goal,
  } = rules;
  const rooms = new Map(policy.spaces.map((room) => [room.id, room]));
  const entities = new Map(policy.entities.map((item) => [item.id, item]));
  const index = new Map(items.map((item, i) => [item.id, i]));
  const name = (id: string) => entities.get(id)!.name;
  const origin = new Map<string, string>();
  if (
    policy.mobility ||
    policy.standingSounds ||
    policy.stateConditions ||
    policy.spaces.some(
      (room) => room.denyEntry || room.lights || room.exits.some((e) => e.lit || e.reverse),
    ) ||
    policy.entities.some(
      (item) =>
        item.discoverBy ||
        item.irreversible ||
        item.irreversibleUses ||
        item.toolUses ||
        item.targetUses ||
        item.visitorUses,
    )
  )
    throw new Error("Caves use only cave movement and item rules");
  for (const { id } of policy.entities) {
    const actor = seed.entities.find((entity) => entity.objectId === id);
    if (
      !actor ||
      !rooms.has(actor.spaceId) ||
      actor.containment?.containerId ||
      (actor.lifecycle && actor.lifecycle.status !== "active")
    )
      throw new Error(`Missing loose cave actor ${id}`);
    origin.set(id, actor.spaceId);
  }
  const start = tinker.route[0]!;
  const hermitRoom = origin.get(hermit.actorId)!;
  if (
    rooms.get(home)?.dark ||
    origin.get(lightId) !== home ||
    origin.get(tinker.actorId) !== start ||
    origin.get(hermit.forkId) !== tinker.choir ||
    tinker.trinkets.some((id) => origin.get(id) !== start) ||
    guards.some((g) => "targetId" in g && origin.get(g.targetId) !== g.from)
  )
    throw new Error("Misplaced cave light, tinker, trinket, fork or target");
  const uses = guards.flatMap((g) =>
    "toolId" in g
      ? [JSON.stringify([g.from, normalize(name(g.toolId)), normalize(name(g.targetId))])]
      : [],
  );
  const names = items.map((item) => normalize(name(item.id)));
  if (
    new Set(uses).size !== uses.length ||
    new Set(names).size !== items.length ||
    names.some((n) => n.startsWith("the ") || n.includes(" on ")) ||
    policy.entities.some((e) => e.group && names.includes(normalize(e.group))) ||
    policy.spaces.some(
      (room) => new Set(room.exits.map((e) => normalize(e.name))).size !== room.exits.length,
    )
  )
    throw new Error("Cave commands must have distinct names");
  const hints = choirHints(policy.spaces, tinker.choir);
  const reading = {
    thing: (id: string) => called(entities.get(id)!),
    room: (id: string) => called(rooms.get(id)!),
  };
  const choir = reading.room(tinker.choir);
  const collector = capitalized(reading.thing(tinker.actorId));
  const lamp = entities.get(lightId)!;
  const darkness = `Light ${yours(lamp)} before entering the dark.`;
  const cornering = `corner ${normalize(name(tinker.actorId))}`;
  const floor = (id: string): Location => ({ room: origin.get(id)! });
  const elementsOf = playedElements(
    { policy, state: seed },
    {
      played: [
        lightId,
        hermit.forkId,
        ...treasures,
        ...tinker.trinkets,
        ...guards.flatMap((g) =>
          "keyId" in g ? [g.keyId] : "toolId" in g ? [g.toolId, g.targetId] : [],
        ),
      ],
      bodies: new Set([
        hermit.actorId,
        tinker.actorId,
        ...(policy.game?.characters ?? []).map(({ id }) => id),
      ]),
      called: reading.thing,
    },
  );
  function initial(): CaveState {
    return {
      visitors: [],
      locations: items.map(({ id }) => (tinker.trinkets.includes(id) ? "tinker" : floor(id))),
      lit: false,
      opened: [],
      phase: 0,
      collected: [],
      won: false,
      ...(elementsOf && { elements: elementsOf.start }),
    };
  }
  const slot = (s: CaveState, id: string) => s.locations[index.get(id)!]!;
  function loose(loc: Location, room: string) {
    return typeof loc === "object" && "room" in loc && loc.room === room;
  }
  // The search builds menus for millions of boards, so name every move once.
  const lightIndex = index.get(lightId)!;
  const forkIndex = index.get(hermit.forkId)!;
  const treasureIndexes = treasures.map((id) => index.get(id)!);
  const itemWords = items.map((item) => {
    const entity = entities.get(item.id)!;
    const n = entity.name;
    return {
      entity,
      take: {
        action: `take ${n}`,
        key: `take:${item.id}`,
        message: `You take the ${n}.`,
      },
      drop: {
        action: `drop ${n}`,
        key: `drop:${item.id}`,
        message: `You leave the ${n} at home.`,
      },
      deposit: {
        action: `deposit ${n}`,
        key: `deposit:${item.id}`,
        message: `You deposit the ${n}.`,
      },
      recall: {
        action: `recall ${n}`,
        key: `recall:${item.id}`,
        exchanged: `${capitalized(reading.thing(item.id))} returns to ${choir}.`,
        floor: `${capitalized(reading.thing(item.id))} returns to its starting place.`,
      },
      treasure: treasures.includes(item.id),
    };
  });
  const exitGuards = new Map(
    policy.spaces.map((room) => [
      room.id,
      room.exits.map((exit) => guards.findIndex((g) => g.from === room.id && g.exit === exit.name)),
    ]),
  );
  const useWords = guards.map((guard) =>
    "toolId" in guard
      ? {
          action: `use ${name(guard.toolId)} on ${name(guard.targetId)}`,
          key: `use:${guard.toolId}:${guard.targetId}`,
          missing: `You need to hold the ${name(guard.toolId)} first.`,
          message: `You open the way toward ${guard.exit}.`,
        }
      : undefined,
  );
  function menu(s: CaveState, actor: string, shared?: SharedProjection) {
    const place = s.visitors.find((v) => v.actor === actor)?.place ?? home;
    const room = rooms.get(place)!;
    const locations = s.locations;
    function heldAt(i: number) {
      const loc = locations[i]!;
      return typeof loc === "object" && "holder" in loc && loc.holder === actor;
    }
    const held = (id: string) => heldAt(index.get(id)!);
    const inventory: (typeof items)[number][] = [];
    const visible: (typeof itemWords)[number]["entity"][] = [];
    const visibleIndexes: number[] = [];
    for (let i = 0; i < items.length; i++) {
      if ((!shared || place === home) && heldAt(i)) inventory.push(items[i]!);
      if (loose(locations[i]!, place)) {
        visible.push(itemWords[i]!.entity);
        visibleIndexes.push(i);
      }
    }
    const load = inventory.reduce((total, item) => total + item.weight, 0);
    const lit = heldAt(lightIndex) && s.lit;
    const moves: Move[] = [];
    if (!s.won) {
      if (!shared || shared.wait) moves.push({ action: "wait", key: "wait", message: "You wait." });
      if (!shared)
        moves.push({
          action: "listen",
          key: "listen",
          message: hints.get(place) ?? `You cannot hear ${choir} from here.`,
        });
      const guarded = exitGuards.get(place)!;
      for (const [e, exit] of room.exits.entries()) {
        const i = guarded[e]!;
        const guard = guards[i];
        if (!shared) {
          const target = rooms.get(exit.to)!;
          const reason =
            (guard && refusal(guard, held, load, s.opened, i)) ??
            (target.dark && !lit ? darkness : undefined);
          moves.push({
            action: `go ${exit.name}`,
            key: `go:${exit.name}`,
            move: { actor, place: exit.to },
            message: target.description,
            reason,
          });
        }
        if (guard && "toolId" in guard && !s.opened.includes(i)) {
          const words = useWords[i]!;
          moves.push({
            action: words.action,
            key: words.key,
            reason: held(guard.toolId) ? undefined : words.missing,
            open: i,
            message: words.message,
          });
        }
      }
      for (const i of visibleIndexes)
        moves.push({
          action: itemWords[i]!.take.action,
          key: itemWords[i]!.take.key,
          item: { index: i, to: { holder: actor } },
          message: itemWords[i]!.take.message,
        });
      if ((!shared || place === home) && heldAt(lightIndex))
        moves.push(
          lit
            ? {
                action: "extinguish",
                key: "extinguish",
                message: `${capitalized(yours(lamp))} goes out.`,
              }
            : { action: "light", key: "light", message: `${capitalized(yours(lamp))} shines.` },
        );
      if (place === home) {
        for (const { id } of inventory) {
          const i = index.get(id)!;
          const words = itemWords[i]!;
          moves.push({
            action: words.drop.action,
            key: words.drop.key,
            drop: true,
            item: { index: i, to: { room: home } },
            message: words.drop.message,
          });
          if (words.treasure)
            moves.push({
              action: words.deposit.action,
              key: words.deposit.key,
              item: { index: i, to: { credit: actor } },
              event: { kind: "deposit", actor, itemId: id },
              message: words.deposit.message,
            });
        }
        if (!shared || shared.recall)
          s.locations.forEach((loc, i) => {
            const id = items[i]!.id;
            const holder = typeof loc === "object" && "holder" in loc ? loc.holder : undefined;
            if (holder === actor || (holder === undefined && !s.left?.includes(id))) return;
            const exchanged = s.collected.includes(id);
            const words = itemWords[i]!.recall;
            moves.push({
              action: words.action,
              key: words.key,
              ...(holder !== undefined && { move: { actor: holder, place: home } }),
              item: { index: i, to: exchanged ? { room: tinker.choir } : floor(id) },
              event: { kind: "recall", itemId: id, ...(holder !== undefined && { holder }) },
              message: `${exchanged ? words.exchanged : words.floor}${holder === undefined ? "" : " Its holder returns home."}`,
            });
          });
      }
      if (!shared && place === tinker.route[s.phase])
        moves.push({ action: cornering, key: "corner", message: "" });
      if (place === hermitRoom) {
        if (!shared) {
          const event = answer(hermit, slot(s, hermit.forkId) === "hermit");
          moves.push({ action: "talk", key: "talk", event, message: event.message });
        }
        if (heldAt(forkIndex)) {
          const clue = answer(hermit, true);
          moves.push({
            action: `return ${name(hermit.forkId)}`,
            key: `return:${hermit.forkId}`,
            item: { index: forkIndex, to: "hermit" },
            event: clue,
            message: clue.message,
          });
        }
      }
    }
    return { place, room, visible, inventory, load, lit, moves };
  }

  function fixed<T>(steps: Generator<LiveDecisionPoint, T, string>) {
    let step = steps.next();
    while (!step.done) step = steps.next(step.value.fallback);
    return step.value;
  }

  function path(from: string, to: string) {
    const previous = new Map<string, string>([[from, from]]);
    for (const place of previous.keys()) {
      if (place === to) {
        const route = [to];
        while (route.at(-1) !== from) route.push(previous.get(route.at(-1)!)!);
        return route.reverse();
      }
      for (const exit of rooms.get(place)!.exits)
        if (!previous.has(exit.to)) previous.set(exit.to, place);
    }
    return undefined;
  }

  // Home is the only drop site. Inspection changes observations, never solver positions.
  const learnedAfter = 3; // Three visitor drops, per the cave learning rule (#1512).
  const sounding = items.flatMap((item, i) => (item.sound ? [{ item, i }] : []));
  const trinkets = tinker.trinkets.map((id) => ({ id, i: index.get(id)! }));
  // Taken or recalled, a thing is no longer lying where a visitor left it.
  const leftAfter = (s: CaveState, m: Move) => {
    const moved = m.item && items[m.item.index]!.id;
    return s.left?.filter((id) => id !== moved);
  };
  // What a leaver held waits to be recalled: traded away, it could strand whoever stays.
  const tradable = (locations: readonly Location[], place: string, left: CaveState["left"]) =>
    sounding.filter(({ item, i }) => loose(locations[i]!, place) && !left?.includes(item.id));
  function trades(locations: readonly Location[], place: string, left: CaveState["left"]) {
    return (
      place !== home &&
      place !== tinker.choir &&
      trinkets.some(({ i }) => locations[i] === "tinker") &&
      sounding.some(({ item, i }) => loose(locations[i]!, place) && !left?.includes(item.id))
    );
  }
  const litAfter = (s: CaveState, m: Move) =>
    m.action === "light" || (s.lit && m.action !== "extinguish" && m.item?.index !== lightIndex);
  const openedAfter = (s: CaveState, m: Move) =>
    m.open === undefined ? s.opened : [...s.opened, m.open].sort((a, b) => a - b);
  const wonAfter = (locations: readonly Location[]) =>
    treasureIndexes.every((i) => {
      const loc = locations[i]!;
      return typeof loc === "object" && "credit" in loc;
    });
  // Only a trade asks a question, so searches settle every other move without a generator.
  function prepare(s: CaveState, m: Move, observe: boolean) {
    const events: CaveEvent[] = m.event ? [m.event] : [];
    const visitors = m.move ? s.visitors.filter((v) => v.actor !== m.move!.actor) : s.visitors;
    const locations = m.item ? replaced(s.locations, m.item.index, m.item.to) : s.locations;
    const phase = (s.phase + 1) % tinker.route.length;
    const place = tinker.route[phase]!;
    const homeDrops = observe ? Math.min(learnedAfter, (s.homeDrops ?? 0) + (m.drop ? 1 : 0)) : 0;
    if (homeDrops === learnedAfter) {
      const start = tinker.route[s.phase]!;
      const outward = path(start, home);
      const back = path(home, start);
      if (outward && back)
        events.push({
          kind: "inspect",
          actorId: tinker.actorId,
          place: home,
          route: [...outward, ...back.slice(1)],
          found: items.filter((_, i) => loose(locations[i]!, home)).map((item) => item.id),
        });
    }
    events.push({ kind: "walk", actorId: tinker.actorId, place });
    const left = leftAfter(s, m);
    const nearby = trades(locations, place, left) ? tradable(locations, place, left) : [];
    return { events, visitors, locations, phase, place, homeDrops, left, nearby };
  }
  /** One turn of `m`; a search names no `actor`, and neither observes nor moves the elements. */
  function* advance(s: CaveState, m: Move, actor?: string) {
    return yield* trade(s, m, prepare(s, m, actor !== undefined), actor);
  }
  function* trade(s: CaveState, m: Move, prepared: ReturnType<typeof prepare>, actor?: string) {
    const { locations, place, nearby } = prepared;
    const exchange = nearby.length
      ? yield* collect(
          tinker,
          reading,
          place,
          home,
          nearby.map(({ item }) => item),
          s.collected,
          trinkets.filter(({ i }) => locations[i] === "tinker").map(({ id }) => id),
        )
      : undefined;
    return settle(s, m, prepared, exchange, actor);
  }
  function settle(
    s: CaveState,
    m: Move,
    { events, visitors, locations, phase, place, homeDrops, left }: ReturnType<typeof prepare>,
    exchange: Exchange | undefined,
    actor?: string,
  ) {
    let after = locations;
    if (exchange) {
      events.push(exchange);
      const traded = replaced(locations, index.get(exchange.itemId)!, { room: tinker.choir });
      traded[index.get(exchange.trinketId)!] = { room: place };
      after = traded;
    }
    const state: CaveState = {
      visitors: m.move && m.move.place !== home ? [...visitors, m.move] : visitors,
      locations: after,
      ...(homeDrops && { homeDrops }),
      phase,
      lit: litAfter(s, m),
      ...(left?.length && { left }),
      collected: exchange ? [...s.collected, exchange.itemId] : s.collected,
      opened: openedAfter(s, m),
      won: wonAfter(after),
    };
    const turned =
      actor !== undefined &&
      elementsOf &&
      s.elements &&
      elementsOf.turn(s.elements, {
        was: whereabouts(s),
        where: whereabouts(state),
        actor,
        reach: reachOf(s, actor),
        ...(m.element && { act: m.element }),
      });
    return {
      state: turned ? { ...state, elements: turned.elements } : state,
      events,
      message: m.message,
      ok: true,
      ...(turned && turned.matter.length && { matter: turned.matter }),
    } as const;
  }

  const placeOf = (s: CaveState, actor: string) =>
    s.visitors.find((v) => v.actor === actor)?.place ?? home;
  /** Where each thing is: a banked treasure lies sheltered at home, out of the weather. */
  function whereabouts(s: CaveState): ReadonlyMap<string, Where> {
    return new Map(
      policy.entities.map(({ id }): [string, Where] => {
        const i = index.get(id);
        if (i === undefined)
          return [
            id,
            { spaceId: id === tinker.actorId ? tinker.route[s.phase]! : origin.get(id)! },
          ];
        const loc = s.locations[i]!;
        if (loc === "hermit") return [id, { spaceId: hermitRoom, holder: hermit.actorId }];
        if (loc === "tinker")
          return [id, { spaceId: tinker.route[s.phase]!, holder: tinker.actorId }];
        if ("room" in loc) return [id, { spaceId: loc.room }];
        if ("holder" in loc) return [id, { spaceId: placeOf(s, loc.holder), holder: loc.holder }];
        return [id, { spaceId: home, container: "" }];
      }),
    );
  }
  function reachOf(s: CaveState, actor: string): PlayedReach {
    const spaceId = placeOf(s, actor);
    const carried = items.flatMap(({ id }) => {
      const loc = slot(s, id);
      return typeof loc === "object" && "holder" in loc && loc.holder === actor ? [id] : [];
    });
    const near = policy.entities.flatMap(({ id }) =>
      id !== hermit.actorId &&
      id !== tinker.actorId &&
      (index.has(id) ? loose(slot(s, id), spaceId) : origin.get(id) === spaceId)
        ? [id]
        : [],
    );
    return { spaceId, carried, near, ...(s.lit && carried.includes(lightId) && { lit: lightId }) };
  }
  /**
   * Why `actor` cannot pour, hold or put back so now, or undefined when they can. `over` says the
   * game takes no more moves: it is won, or its host's turns ran out.
   */
  function elementRefusal(
    s: CaveState,
    actor: string,
    act: PlayedAct,
    over = s.won,
  ): Refusal | undefined {
    const reach = reachOf(s, actor);
    if (act.kind === "restore") {
      // Once the game is over nobody walks, so what burned can be put back from anywhere.
      if (reach.spaceId !== home && !over)
        return { code: "policy-denied", reason: "You can put things back only from home." };
      return s.elements?.things[act.objectId]?.ash
        ? undefined
        : { code: "not-broken", reason: "Nothing burned goes by that name." };
    }
    return elementsOf && s.elements
      ? elementsOf.refusal(s.elements, whereabouts(s), reach, act)
      : inertRefusal(reach, act, reading.thing);
  }
  /** The turn a pour, a hold or a putting back takes: the cave's own `wait`, with that act in it. */
  function elementMove(s: CaveState, actor: string, act: PlayedAct, over?: boolean): Move {
    const thing = entities.has(act.objectId) ? reading.thing(act.objectId) : "";
    const other = act.kind === "hold" ? act.targetId : act.kind === "pour" ? act.into : undefined;
    const onto = other !== undefined && entities.has(other) ? reading.thing(other) : "";
    const message =
      act.kind === "hold"
        ? `You hold ${thing} to ${onto}.`
        : act.kind === "restore"
          ? `${capitalized(thing)} is as it was before it burned.`
          : other === undefined
            ? `You pour out ${thing}.`
            : elementsOf && s.elements && elementsOf.holds(s.elements, other)
              ? `You pour ${thing} into ${onto}.`
              : `You pour ${thing} out over ${onto}.`;
    const reason = elementRefusal(s, actor, act, over)?.reason;
    return { action: "wait", key: playedKey(act), element: act, message, reason };
  }

  /** `visitor` is the acting visitor's name, as the characters know them. */
  function* steps(
    state: CaveState,
    text: string,
    actor: string,
    visitor: string,
  ): Generator<LiveDecisionPoint, CaveTurn, string> {
    const act = playedAct(text);
    // A won cave can have no undo: what burned there can still be put back.
    if (state.won && act?.kind !== "restore")
      return { ok: false, reason: "All treasures are home." };
    const { visible, moves, place } = menu(state, actor);
    if (act) return yield* chosen(state, elementMove(state, actor, act), place, actor, visitor);
    const parsed = yield* parseCommand(text, visible, actor);
    if ("reason" in parsed) return { ok: false, reason: parsed.reason };
    return yield* chosen(
      state,
      moves.find((m) => normalize(m.action) === parsed.command),
      place,
      actor,
      visitor,
    );
  }
  /**
   * One typed move by its key (`take:<id>`, `go:<exit>`, `use:<tool>:<target>`, ...): no text is
   * parsed and no name is matched, so the move is exactly the one its ids name. `over` is as in
   * `elementRefusal`.
   */
  function* typedSteps(
    state: CaveState,
    key: string,
    actor: string,
    visitor: string,
    over?: boolean,
  ): Generator<LiveDecisionPoint, CaveTurn, string> {
    const act = playedAct(key);
    if (state.won && act?.kind !== "restore")
      return { ok: false, reason: "All treasures are home." };
    const { moves, place } = menu(state, actor);
    return yield* chosen(
      state,
      act ? elementMove(state, actor, act, over) : moves.find((m) => m.key === key),
      place,
      actor,
      visitor,
    );
  }
  function* chosen(
    state: CaveState,
    move: Move | undefined,
    place: string,
    actor: string,
    visitor: string,
  ): Generator<LiveDecisionPoint, CaveTurn, string> {
    if (!move || move.reason)
      return { ok: false, reason: move?.reason ?? "You cannot do that here." };
    if (move.key === "corner") {
      const event = yield* corner(tinker.actorId, place, collector, choir);
      return yield* advance(state, { ...move, event, message: event.message }, actor);
    }
    if (move.event?.kind === "speech") {
      const event = yield* converse(
        hermit,
        visitor,
        move.item?.to === "hermit" || slot(state, hermit.forkId) === "hermit",
      );
      return yield* advance(state, { ...move, event, message: event.message }, actor);
    }
    return yield* advance(state, move, actor);
  }
  function turn(state: CaveState, text: string, actor = "solo"): CaveTurn {
    return fixed(steps(state, text, actor, "Visitor 1"));
  }
  function* transitions(
    state: CaveState,
    actor = "solo",
    filter?: SharedProjection | ((action: string) => boolean),
  ) {
    const shared = typeof filter === "function" ? undefined : filter;
    const include = typeof filter === "function" ? filter : undefined;
    for (const m of menu(state, actor, shared).moves)
      if (!m.reason && (!include || include(m.action))) {
        const prepared = prepare(state, m, false);
        const turn = prepared.nearby.length
          ? fixed(trade(state, m, prepared))
          : settle(state, m, prepared, undefined);
        yield { action: m.action, state: turn.state };
      }
  }
  /**
   * The shared transitions of `transitions(state, actor, shared)`, each with
   * its `key(next, true)` and whether the tinker traded. A move without a
   * trade is keyed before its state is built, so a search builds `next()` only
   * for boards it has not seen.
   */
  function sharedTransitions(
    state: CaveState,
    actor: string,
    shared: SharedProjection,
    each: (key: number | string, traded: boolean, next: () => CaveState) => void,
  ) {
    const phase = (state.phase + 1) % tinker.route.length;
    const place = tinker.route[phase]!;
    for (const m of menu(state, actor, shared).moves) {
      if (m.reason) continue;
      const locations = m.item
        ? replaced(state.locations, m.item.index, m.item.to)
        : state.locations;
      if (trades(locations, place, leftAfter(state, m))) {
        const next = fixed(advance(state, m)).state;
        each(key(next, true), next.collected.length > state.collected.length, () => next);
        continue;
      }
      const changed = m.item ? m.item.index : -1;
      const board: CaveState = {
        visitors: [],
        locations,
        phase,
        lit: litAfter(state, m),
        collected: state.collected,
        opened: openedAfter(state, m),
        won: wonAfter(locations),
      };
      each(
        encode(board, true, state.locations, changed),
        false,
        () => fixed(advance(state, m)).state,
      );
    }
  }
  // Explicit names avoid ambiguity. Speech and corner answers change only the
  // transcript, so only the collection choice branches the physical turn.
  function* responses(state: CaveState) {
    for (const move of menu(state, "solo").moves) {
      if (move.reason) continue;
      const turn = advance(state, move);
      const first = turn.next();
      if (first.done) {
        yield { action: move.action, outcomes: [first.value.state] };
        continue;
      }
      const outcomes = first.value.options.map(({ key }, index) => {
        const branch = index === 0 ? turn : advance(state, move);
        if (index !== 0) branch.next();
        const result = branch.next(key);
        if (!result.done) throw new Error("Unexpected second physical cave decision");
        return result.value.state;
      });
      yield { action: move.action, outcomes };
    }
  }
  function actions(state: CaveState, actor = "solo") {
    return menu(state, actor)
      .moves.filter((m) => !m.reason)
      .map((m) => m.action);
  }
  function view(s: CaveState, actor = "solo") {
    const { place, room, inventory, visible, lit, load, moves } = menu(s, actor);
    const light: "daylight" | "lantern" | "dark" = !room.dark
      ? "daylight"
      : lit
        ? "lantern"
        : "dark";
    const fixtures = policy.entities.filter(
      (e) =>
        !index.has(e.id) &&
        (e.id === tinker.actorId ? tinker.route[s.phase] : origin.get(e.id)) === place,
    );
    const remaining = treasures
      .filter((id) => {
        const loc = slot(s, id);
        return typeof loc !== "object" || !("credit" in loc);
      })
      .map(name);
    const credit = s.locations.filter(
      (loc) => typeof loc === "object" && "credit" in loc && loc.credit === actor,
    ).length;
    return {
      place,
      name: room.name,
      description: room.description,
      exits: room.exits.map((e) => e.name),
      visible: [...visible, ...fixtures].map((e) => e.name),
      inventory: inventory.map((i) => name(i.id)),
      lit,
      light,
      load,
      goal,
      remaining,
      credit,
      score: treasures.length - remaining.length,
      won: s.won,
      actions: moves.filter((m) => !m.reason).map((m) => m.action),
    };
  }
  /** What `actor`'s senses reach of the elements where they are: the place's and each thing's. */
  function facts(s: CaveState, actor: string) {
    const { spaceId, carried, near, lit } = reachOf(s, actor);
    const sees = !rooms.get(spaceId)!.dark || lit !== undefined;
    if (!elementsOf || !s.elements) return placeFacts({ policy, state: seed }, spaceId, sees);
    return elementsOf.facts(s.elements, spaceId, sees, [...near, ...carried]);
  }
  /** The fire cues that begin for `actor` between two of their states, or as they come to one. */
  function cues(before: CaveState | undefined, after: CaveState, actor: string): FireCue[] {
    const side = (s: CaveState | undefined) =>
      s?.elements && {
        elements: s.elements,
        where: whereabouts(s),
        spaceId: placeOf(s, actor),
      };
    const now = side(after);
    return elementsOf && now ? elementsOf.cues(side(before), now) : [];
  }
  // A room number, a holder string and a one-element credit array cannot alias.
  function position(s: CaveState) {
    return JSON.stringify([
      s.visitors,
      s.locations.map((loc) => {
        if (loc === "hermit") return true;
        if (loc === "tinker") return false;
        if ("room" in loc) return roomNumbers.get(loc.room);
        if ("holder" in loc) return loc.holder;
        return [loc.credit];
      }),
      s.lit,
      s.opened,
      s.phase,
      s.collected,
      s.won,
    ]);
  }
  // Searches key millions of boards. Small caves pack every fact into one
  // safe integer: collected ids in bijective numeration, then fixed-radix
  // fields. Anything that does not fit falls back to the string position.
  const roomNumbers = new Map(policy.spaces.map((room, i) => [room.id, i]));
  const holderNumbers = new Map<string, number>();
  const creditNumbers = new Map<string, number>();
  const holderCap = 16;
  const creditCap = 8;
  const actorCap = 2;
  function capped(numbers: Map<string, number>, text: string, cap: number) {
    let n = numbers.get(text);
    if (n === undefined && numbers.size < cap) numbers.set(text, (n = numbers.size));
    return n;
  }
  const roomCount = policy.spaces.length;
  const slotRadix = 2 + roomCount + holderCap + creditCap;
  const visitorRadix = 1 + roomCount * actorCap;
  const sharedHolderCodes: (number | undefined)[] = [];
  const sharedOwners: string[] = [];
  /** A slot's code, its holder's name, or undefined when it has no code. */
  function slotCode(loc: Location, shared: boolean) {
    if (loc === "hermit") return 0;
    if (loc === "tinker") return 1;
    if ("room" in loc) {
      const room = roomNumbers.get(loc.room);
      return room === undefined ? undefined : 2 + room;
    }
    if ("holder" in loc) return loc.holder;
    const c = capped(creditNumbers, shared ? "solo" : loc.credit, creditCap);
    return c === undefined ? undefined : 2 + roomCount + holderCap + c;
  }
  // Successive keys share most slots and the collected list, so remember the last ones.
  let baseFor: readonly Location[] | undefined;
  let baseShared = false;
  const baseCodes: (number | string | undefined)[] = [];
  let collectedFor: readonly string[] | undefined;
  let collectedTotal: number | undefined;
  /**
   * An exact key for `position(s)`, or with `shared` for the board that keeps
   * the partition of items into inventories, numbering holders in first-item
   * order and dropping visitors and deposit attribution.
   */
  function key(s: CaveState, shared = false) {
    return encode(s, shared, undefined, -1);
  }
  /** `key(s, shared)`, given that `s.locations` matches `base` except at `changed`. */
  function encode(
    s: CaveState,
    shared: boolean,
    base: readonly Location[] | undefined,
    changed: number,
  ): number | string {
    if (s.collected !== collectedFor) {
      let prefix: number | undefined = 0;
      for (const id of s.collected) {
        const i = index.get(id);
        if (i === undefined) {
          prefix = undefined;
          break;
        }
        prefix = prefix * (items.length + 1) + i + 1;
      }
      collectedFor = s.collected;
      collectedTotal = prefix;
    }
    if (collectedTotal === undefined) return fallback(s, shared);
    let total = collectedTotal;
    if (base && (base !== baseFor || shared !== baseShared)) {
      baseCodes.length = 0;
      for (const loc of base) baseCodes.push(slotCode(loc, shared));
      baseFor = base;
      baseShared = shared;
    }
    let visitors = 0;
    if (!shared && s.visitors.length) {
      const [visitor] = s.visitors;
      const actor = capped(holderNumbers, visitor!.actor, actorCap);
      const room = roomNumbers.get(visitor!.place);
      if (s.visitors.length > 1 || actor === undefined || actor >= actorCap || room === undefined)
        return fallback(s, shared);
      visitors = 1 + room + roomCount * actor;
    }
    total = total * visitorRadix + visitors;
    sharedOwners.length = 0;
    const { locations } = s;
    for (let i = 0; i < locations.length; i++) {
      let code = base && i !== changed ? baseCodes[i] : slotCode(locations[i]!, shared);
      if (typeof code === "string") {
        let h: number | undefined;
        if (shared) {
          let n = sharedOwners.indexOf(code);
          if (n < 0) n = sharedOwners.push(code) - 1;
          h = sharedHolderCodes[n] ??= capped(holderNumbers, String(n), holderCap);
        } else h = capped(holderNumbers, code, holderCap);
        code = h === undefined ? undefined : 2 + roomCount + h;
      }
      if (code === undefined) return fallback(s, shared);
      total = total * slotRadix + code;
    }
    total = total * 4 + (s.lit ? 1 : 0) + (s.won ? 2 : 0);
    if (!(s.phase >= 0 && s.phase < tinker.route.length)) return fallback(s, shared);
    total = total * tinker.route.length + s.phase;
    let mask = 0;
    let last = -1;
    for (const i of s.opened) {
      if (!(i > last && i < guards.length && Number.isInteger(i))) return fallback(s, shared);
      mask += 2 ** i;
      last = i;
    }
    total = total * 2 ** guards.length + mask;
    return total <= Number.MAX_SAFE_INTEGER ? total : fallback(s, shared);
  }
  function fallback(s: CaveState, shared: boolean) {
    if (!shared) return position(s);
    const owners = new Map<string, string>();
    const locations = s.locations.map((slot): Location => {
      if (typeof slot === "string" || "room" in slot) return slot;
      if ("credit" in slot) return { credit: "solo" };
      if (!owners.has(slot.holder)) owners.set(slot.holder, String(owners.size));
      return { holder: owners.get(slot.holder)! };
    });
    return position({ ...s, locations, visitors: [] });
  }
  return {
    /** The refusal for entering the dark without a burning light. */
    darkness,
    initial,
    turn,
    steps,
    typedSteps,
    actions,
    view,
    transitions,
    sharedTransitions,
    responses,
    position,
    elementRefusal,
    facts,
    cues,
    key,
  };
}
