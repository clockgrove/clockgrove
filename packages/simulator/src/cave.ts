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
  playedAct,
  placeFacts,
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
}

export interface CaveRenewal {
  readonly kind: "renewal";
  readonly rule: "per-visitor";
  readonly actor: string;
  readonly cause: "first-accepted-command";
  readonly turn: number;
}

export type CaveEvent =
  | CaveRenewal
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
  | { kind: "recall"; itemId: string; holder: string };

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
  function menu(s: CaveState, actor: string, shared?: SharedProjection) {
    const place = s.visitors.find((v) => v.actor === actor)?.place ?? home;
    const room = rooms.get(place)!;
    function held(id: string) {
      const loc = slot(s, id);
      return typeof loc === "object" && "holder" in loc && loc.holder === actor;
    }
    const inventory = shared && place !== home ? [] : items.filter((i) => held(i.id));
    const load = inventory.reduce((total, item) => total + item.weight, 0);
    const lit = held(lightId) && s.lit;
    const visible = items
      .filter((item) => loose(slot(s, item.id), place))
      .map((item) => entities.get(item.id)!);
    const moves: Move[] = [];
    if (!s.won) {
      if (!shared || shared.wait) moves.push({ action: "wait", key: "wait", message: "You wait." });
      if (!shared)
        moves.push({
          action: "listen",
          key: "listen",
          message: hints.get(place) ?? `You cannot hear ${choir} from here.`,
        });
      for (const exit of room.exits) {
        const i = guards.findIndex((g) => g.from === place && g.exit === exit.name);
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
          moves.push({
            action: `use ${name(guard.toolId)} on ${name(guard.targetId)}`,
            key: `use:${guard.toolId}:${guard.targetId}`,
            reason: held(guard.toolId)
              ? undefined
              : `You need to hold the ${name(guard.toolId)} first.`,
            open: i,
            message: `You open the way toward ${exit.name}.`,
          });
        }
      }
      for (const item of visible)
        moves.push({
          action: `take ${item.name}`,
          key: `take:${item.id}`,
          item: { index: index.get(item.id)!, to: { holder: actor } },
          message: `You take the ${item.name}.`,
        });
      if ((!shared || place === home) && held(lightId))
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
          moves.push({
            action: `drop ${name(id)}`,
            key: `drop:${id}`,
            drop: true,
            item: { index: i, to: { room: home } },
            message: `You leave the ${name(id)} at home.`,
          });
          if (treasures.includes(id))
            moves.push({
              action: `deposit ${name(id)}`,
              key: `deposit:${id}`,
              item: { index: i, to: { credit: actor } },
              event: { kind: "deposit", actor, itemId: id },
              message: `You deposit the ${name(id)}.`,
            });
        }
        if (!shared || shared.recall)
          s.locations.forEach((loc, i) => {
            if (typeof loc !== "object" || !("holder" in loc) || loc.holder === actor) return;
            const id = items[i]!.id;
            const exchanged = s.collected.includes(id);
            moves.push({
              action: `recall ${name(id)}`,
              key: `recall:${id}`,
              move: { actor: loc.holder, place: home },
              item: { index: i, to: exchanged ? { room: tinker.choir } : floor(id) },
              event: { kind: "recall", holder: loc.holder, itemId: id },
              message: `${capitalized(reading.thing(id))} returns to ${exchanged ? choir : "its starting place"}. Its holder returns home.`,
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
        if (held(hermit.forkId)) {
          const clue = answer(hermit, true);
          moves.push({
            action: `return ${name(hermit.forkId)}`,
            key: `return:${hermit.forkId}`,
            item: { index: index.get(hermit.forkId)!, to: "hermit" },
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
  /** One turn of `m`; a search names no `actor`, and neither observes nor moves the elements. */
  function* advance(s: CaveState, m: Move, actor?: string) {
    const observe = actor !== undefined;
    const events: CaveEvent[] = m.event ? [m.event] : [];
    const visitors = m.move ? s.visitors.filter((v) => v.actor !== m.move!.actor) : s.visitors;
    const locations = m.item ? s.locations.with(m.item.index, m.item.to) : s.locations;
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
    let exchange: Exchange | undefined;
    if (
      place !== home &&
      place !== tinker.choir &&
      trinkets.some(({ i }) => locations[i] === "tinker")
    ) {
      const nearby = sounding.filter(({ i }) => loose(locations[i]!, place));
      if (nearby.length)
        exchange = yield* collect(
          tinker,
          reading,
          place,
          home,
          nearby.map(({ item }) => item),
          s.collected,
          trinkets.filter(({ i }) => locations[i] === "tinker").map(({ id }) => id),
        );
    }
    let after = locations;
    if (exchange) {
      events.push(exchange);
      after = locations
        .with(index.get(exchange.itemId)!, { room: tinker.choir })
        .with(index.get(exchange.trinketId)!, { room: place });
    }
    const state: CaveState = {
      visitors: m.move && m.move.place !== home ? [...visitors, m.move] : visitors,
      locations: after,
      ...(homeDrops && { homeDrops }),
      phase,
      lit:
        m.action === "light" ||
        (s.lit && m.action !== "extinguish" && m.item?.index !== index.get(lightId)),
      collected: exchange ? [...s.collected, exchange.itemId] : s.collected,
      opened: m.open === undefined ? s.opened : [...s.opened, m.open].sort((a, b) => a - b),
      won: treasures.every((id) => {
        const loc = after[index.get(id)!]!;
        return typeof loc === "object" && "credit" in loc;
      }),
    };
    const turned =
      observe &&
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
  /** Why `actor` cannot pour, hold or put back so now, or undefined when they can. */
  function elementRefusal(s: CaveState, actor: string, act: PlayedAct): Refusal | undefined {
    const reach = reachOf(s, actor);
    if (act.kind === "restore") {
      // Once the cave is won nobody walks, so what burned can be put back from anywhere.
      if (reach.spaceId !== home && !s.won)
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
  function elementMove(s: CaveState, actor: string, act: PlayedAct): Move {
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
    const reason = elementRefusal(s, actor, act)?.reason;
    return { action: "wait", key: playedKey(act), element: act, message, reason };
  }

  function* steps(
    state: CaveState,
    text: string,
    actor: string,
  ): Generator<LiveDecisionPoint, CaveTurn, string> {
    const act = playedAct(text);
    // A won cave has no undo on a shared board: what burned there can still be put back.
    if (state.won && act?.kind !== "restore")
      return { ok: false, reason: "All treasures are home." };
    const { visible, moves, place } = menu(state, actor);
    if (act) return yield* chosen(state, elementMove(state, actor, act), place, actor);
    const parsed = yield* parseCommand(text, visible, actor);
    if ("reason" in parsed) return { ok: false, reason: parsed.reason };
    return yield* chosen(
      state,
      moves.find((m) => normalize(m.action) === parsed.command),
      place,
      actor,
    );
  }
  /**
   * One typed move by its key (`take:<id>`, `go:<exit>`, `use:<tool>:<target>`, ...): no text is
   * parsed and no name is matched, so the move is exactly the one its ids name.
   */
  function* typedSteps(
    state: CaveState,
    key: string,
    actor: string,
  ): Generator<LiveDecisionPoint, CaveTurn, string> {
    if (state.won) return { ok: false, reason: "All treasures are home." };
    const { moves, place } = menu(state, actor);
    const act = playedAct(key);
    return yield* chosen(
      state,
      act ? elementMove(state, actor, act) : moves.find((m) => m.key === key),
      place,
      actor,
    );
  }
  function* chosen(
    state: CaveState,
    move: Move | undefined,
    place: string,
    actor: string,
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
        actor,
        move.item?.to === "hermit" || slot(state, hermit.forkId) === "hermit",
      );
      return yield* advance(state, { ...move, event, message: event.message }, actor);
    }
    return yield* advance(state, move, actor);
  }
  function turn(state: CaveState, text: string, actor = "solo"): CaveTurn {
    return fixed(steps(state, text, actor));
  }
  function* transitions(
    state: CaveState,
    actor = "solo",
    filter?: SharedProjection | ((action: string) => boolean),
  ) {
    const shared = typeof filter === "function" ? undefined : filter;
    const include = typeof filter === "function" ? filter : undefined;
    for (const m of menu(state, actor, shared).moves)
      if (!m.reason && (!include || include(m.action)))
        yield { action: m.action, state: fixed(advance(state, m)).state };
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
  const roomNumbers = new Map(policy.spaces.map((room, i) => [room.id, i]));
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
  return {
    renewal: rules.renewal,
    /** The refusal for entering the dark without a burning light. */
    darkness,
    initial,
    turn,
    steps,
    typedSteps,
    actions,
    view,
    transitions,
    responses,
    position,
    elementRefusal,
    facts,
    cues,
  };
}
