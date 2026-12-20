import { decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalSerialize } from "@clockgrove/kernel";
import { bindCave, type CaveState } from "../src/cave.js";
import type { Rules } from "../src/cave-choices.js";
import {
  createPrivateGameWorld,
  type ExpeditionAction,
  type ExpeditionState,
  type PrivateGameDefinition,
  SCENARIO_LIMITS,
} from "../src/index.js";
import { explore, type Position } from "../src/walkthrough.js";
import { failed, succeed } from "./envelope.js";

export function checkWinnability(definition: PrivateGameDefinition) {
  const { win, expedition, points = [] } = definition.policy.game ?? {};
  if (definition.policy.game?.cave) {
    let game: ReturnType<typeof bindCave>;
    try {
      game = bindCave(definition, decodeOpaqueId(definition.policy.entrySpaceId, "SpaceId"));
    } catch {
      return failed({
        code: "INVALID_GAME",
        path: "game.cave",
        message: "The visitor policy cannot run this cave.",
      });
    }
    return checkCave(game, definition.policy.game.cave, definition.policy.entrySpaceId);
  }
  if (!win && !expedition)
    return failed({
      code: "INVALID_GAME",
      path: "game.win",
      message: "The visitor policy needs a winning event or required points.",
    });
  const issuer = { issue: () => ({ gameId: "game-check", guestId: "guest-check" }) };
  const world = createPrivateGameWorld(definition, issuer);
  if (expedition) {
    let game: ReturnType<typeof world.expedition>;
    try {
      game = world.expedition(issuer);
    } catch {
      return failed({
        code: "INVALID_GAME",
        path: "game.expedition",
        message: "The visitor policy cannot run this expedition.",
      });
    }
    return checkExpedition(game);
  }
  const { start, winning, reached } = explore(
    definition.policy,
    () => world.start(issuer),
    "complete",
  );

  const goals = points.filter(({ id }) => !reached.has(id));
  const first = winning[0];
  if (!first || goals.length) {
    if (!first && win && !("points" in win)) goals.push({ id: "win", when: win });
    if (!goals.length && win && "points" in win)
      goals.push(...points.filter(({ id }) => win.points.includes(id)));
    return failed(
      {
        code: "UNREACHABLE_GOAL",
        path: "game",
        message: "The listed goals or their required combination cannot be reached.",
      },
      { spaceId: start.spaceId, route: [], step: "start", goals },
    );
  }

  assignDistances(winning);
  // A position is trapped when even its shortest arrival leaves too few turns to win from it.
  // Later arrivals through a cycle only waste turns the player chose to spend.
  const seen = new Set<Position>([start]);
  for (const position of seen) {
    if (position.route.length + position.remaining > SCENARIO_LIMITS.steps) {
      const step = position.route.at(-1);
      return failed(
        {
          code: "TRAPPED",
          path: "game",
          message: "No winning continuation from this position.",
        },
        { spaceId: position.spaceId, route: position.route, step: step ?? "start", goals: [] },
      );
    }
    for (const { target } of position.moves) seen.add(target);
  }
  return succeed({ walkthrough: first.route });
}

interface SearchPosition {
  previous: SearchPosition[];
  remaining: number;
}

function assignDistances(winning: SearchPosition[]) {
  // Multi-source reverse BFS assigns the minimum number of turns to any win.
  for (const position of winning) {
    for (const previous of position.previous) {
      if (previous.remaining !== Infinity) continue;
      previous.remaining = position.remaining + 1;
      winning.push(previous);
    }
  }
}

interface ExpeditionPosition extends SearchPosition {
  state: ExpeditionState;
  route: ExpeditionAction[];
}

/** Check all physical turns, including accepting every fatal confirmation. */
function checkExpedition(
  game: ReturnType<ReturnType<typeof createPrivateGameWorld>["expedition"]>,
) {
  const positions = new Map<string, ExpeditionPosition>();
  const winning: ExpeditionPosition[] = [];
  const deaths: Partial<Record<ExpeditionAction, number>> = {};
  const recoveries = new Set<ExpeditionPosition>();

  function visit(state: ExpeditionState, route: ExpeditionAction[]) {
    const key = canonicalSerialize(state);
    const known = positions.get(key);
    if (known) return known;
    const position: ExpeditionPosition = {
      state,
      route,
      previous: [],
      remaining: state.won ? 0 : Infinity,
    };
    positions.set(key, position);
    if (state.won) winning.push(position);
    return position;
  }

  visit(game.initial(), []);
  for (const position of positions.values()) {
    for (const action of game.actions(position.state)) {
      const turn = game.turn(position.state, action)!;
      const target = visit(turn.state, [...position.route, action]);
      target.previous.push(position);
      if (turn.events.some((event) => event.kind === "death")) {
        deaths[action] = (deaths[action] ?? 0) + 1;
        recoveries.add(target);
      }
    }
  }

  const first = winning[0];
  if (!first)
    return failed({
      code: "UNREACHABLE_GOAL",
      path: "game.expedition",
      message: "The expedition goal cannot be reached.",
    });
  assignDistances(winning);
  for (const { state, route, remaining } of positions.values()) {
    if (remaining === Infinity)
      return failed(
        {
          code: "TRAPPED",
          path: "game.expedition",
          message: "No winning continuation from this position.",
        },
        { state, route },
      );
  }
  return succeed({
    walkthrough: first.route,
    positions: positions.size,
    deaths,
    recoveries: recoveries.size,
  });
}

interface CavePosition extends SearchPosition {
  state: CaveState;
  previous: CavePosition[];
  action: string | undefined;
}

function caveRoute(position: CavePosition) {
  const route: string[] = [];
  // The first incoming edge discovered by BFS gives a shortest route, even in cycles.
  while (position.action !== undefined) {
    route.push(position.action);
    position = position.previous[0]!;
  }
  return route.reverse();
}

type Cave = ReturnType<typeof bindCave>;

function checkCave(game: Cave, rules: Rules, home: string) {
  const positions = new Map<string, CavePosition>();
  const winning: CavePosition[] = [];
  function visit(state: CaveState, action?: string) {
    const key = game.position(state);
    const known = positions.get(key);
    if (known) return known;
    const position: CavePosition = {
      state,
      action,
      previous: [],
      remaining: state.won ? 0 : Infinity,
    };
    positions.set(key, position);
    if (state.won) winning.push(position);
    return position;
  }

  visit(game.initial());
  for (const position of positions.values()) {
    for (const { state, action } of game.transitions(position.state)) {
      const target = visit(state, action);
      if (target.previous.at(-1) !== position) target.previous.push(position);
    }
  }

  const first = winning[0];
  if (!first)
    return failed({
      code: "UNREACHABLE_GOAL",
      path: "game.cave",
      message: "The treasures cannot all be brought home.",
    });
  assignDistances(winning);
  for (const position of positions.values()) {
    if (position.remaining === Infinity)
      return failed(
        {
          code: "TRAPPED",
          path: "game.cave",
          message: "No winning continuation from this position.",
        },
        { state: position.state, route: caveRoute(position) },
      );
  }
  for (const state of recoveryBoards(game, rules, home)) {
    if (!canFinish(game, state, positions))
      return failed(
        {
          code: "UNPROVEN_RECOVERY",
          path: "game.cave",
          message: "Cannot guarantee victory after shared recall.",
        },
        { state },
      );
  }
  return succeed({ walkthrough: caveRoute(first), positions: positions.size });
}

// A fresh visitor at home can recall every holding. Other visitors then have
// no effect on this visitor's turns. Include even boards whose combination of
// deposits, drops and exchanges might not occur together. Closing every gate
// can only make a solution harder (replace a redundant use by a wait).
function* recoveryBoards(
  game: Cave,
  { items, treasures, decisions: { tinker, hermit } }: Rules,
  home: string,
) {
  const seed = game.initial();
  const treasureIndices = treasures.map((id) => items.findIndex((item) => item.id === id));
  function* combinations(i: number, board: CaveState): Generator<CaveState> {
    const item = items[i];
    if (!item) {
      if (
        !treasureIndices.every((index) => {
          const slot = board.locations[index]!;
          return typeof slot === "object" && "credit" in slot;
        })
      )
        yield board;
      return;
    }

    const origin = seed.locations[i]!;
    // Silent trinkets are never required. Their position and the order of
    // past exchanges do not affect future collections or a winning route.
    if (typeof origin !== "object" || !("room" in origin)) {
      yield* combinations(i + 1, board);
      return;
    }
    const histories = [board];
    if (
      item.sound &&
      origin.room !== home &&
      origin.room !== tinker.choir &&
      tinker.route.includes(origin.room) &&
      board.collected.length < tinker.trinkets.length
    ) {
      // Recall the sole holding to determine the exchanged item's recovery
      // location. Other walk effects are covered by the remaining choices.
      const collected = [...board.collected, item.id];
      const held = { ...board, collected, locations: board.locations.with(i, { holder: "other" }) };
      const recall = Array.from(game.transitions(held)).find((move) =>
        move.action.startsWith("recall "),
      )!;
      histories.push({
        ...board,
        collected,
        locations: board.locations.with(i, recall.state.locations[i]!),
      });
    }
    for (const state of histories) {
      yield* combinations(i + 1, state);
      if (treasures.includes(item.id))
        yield* combinations(i + 1, {
          ...state,
          locations: state.locations.with(i, { credit: "solo" }),
        });
      if (item.id === hermit.forkId)
        yield* combinations(i + 1, { ...state, locations: state.locations.with(i, "hermit") });
      if (origin.room !== home)
        yield* combinations(i + 1, {
          ...state,
          locations: state.locations.with(i, { room: home }),
        });
    }
  }
  // At any phase the rescuer can wait until phase zero. Every resulting
  // exchange is already covered by the choices above.
  yield* combinations(0, seed);
}

function canFinish(game: Cave, start: CaveState, proven: Map<string, CavePosition>) {
  const queue = new Map([[game.position(start), start]]);
  for (const [key, board] of queue) {
    if (board.won || proven.has(key)) return true;
    for (const { state } of game.transitions(board)) queue.set(game.position(state), state);
  }
  return false;
}
