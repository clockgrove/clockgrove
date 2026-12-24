import { decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalSerialize } from "@clockgrove/kernel";
import { bindCave, type CaveState } from "../src/cave.js";
import type { Rules } from "../src/cave-choices.js";
import { caveGames } from "../src/cave-session.js";
import {
  createPrivateGameWorld,
  type ExpeditionAction,
  type ExpeditionState,
  type PrivateGameDefinition,
  SCENARIO_LIMITS,
} from "../src/index.js";
import { explore, type Position } from "../src/walkthrough.js";
import { caveStrategy } from "./cave-strategy.js";
import { failed, type Outcome, succeed } from "./envelope.js";
import {
  caveFacts,
  caveFactWords,
  caveWay,
  findRoutes,
  type Goal,
  type Graph,
  ordinaryFactWords,
  ordinaryGoals,
  ordinaryGraph,
  report,
  sealedRoutes,
  trapHow,
  trapsOf,
} from "./routes.js";
import { exploreShared } from "./shared-cave.js";
import { checkSharedPlay } from "./shared-play.js";

/**
 * Decision: the default bound on positions an ordinary check records, above the largest world issue
 * 1893 records finishing (a 23-place cave at 1,682,497 positions).
 */
export const WINNABILITY_POSITION_LIMIT = 2_000_000;

function tooLarge(limit: number) {
  return failed(
    {
      code: "TOO_LARGE",
      path: "game",
      message: `The world is too large to finish checking within ${limit} positions.`,
    },
    { positions: limit },
  );
}

/** The one goal of a cave or an expedition. */
const victory: Goal = { goal: "win", kind: "win" };

const issuer = { issue: () => ({ gameId: "game-check", guestId: "guest-check" }) };

export function checkWinnability(
  definition: PrivateGameDefinition,
  decisions: "fixed" | "worst-case" = "fixed",
  limit = WINNABILITY_POSITION_LIMIT,
) {
  const { win, expedition, cave, points = [] } = definition.policy.game ?? {};
  if (cave) {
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
    if (decisions === "worst-case") {
      const proof = caveStrategy(game, limit);
      if ("tooLarge" in proof) return tooLarge(proof.tooLarge);
      if (proof.trapped)
        return failed(
          {
            code: "TRAPPED",
            path: "game.cave",
            message: "No guaranteed win against every legal decision.",
          },
          { state: proof.state, route: proof.route },
        );
      return succeed({ positions: proof.positions, turns: proof.turns });
    }
    const hermit = definition.state.entities.find(
      (e) => e.objectId === cave.decisions.hermit.actorId,
    )!;
    return checkCave(game, definition.policy, hermit.spaceId, limit);
  }
  if (decisions === "worst-case")
    return failed({
      code: "INVALID_GAME",
      path: "game.cave",
      message: "Worst-case decisions require a cave.",
    });
  if (!win && !expedition)
    return failed({
      code: "INVALID_GAME",
      path: "game.win",
      message: "The visitor policy needs a winning event or required points.",
    });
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
    return checkExpedition(game, limit);
  }
  const tests = !!definition.policy.game?.skillTests?.length;
  // With tests of skill, every result an app could claim is a possible play.
  const { start, winning, reached, positions, complete } = explore(
    definition.policy,
    () => world.start(issuer),
    "complete",
    limit,
    tests,
  );
  if (!complete) return tooLarge(positions);

  const { policy } = definition;
  const order = ordinaryGoals(policy);
  const graph = { ...ordinaryGraph(policy, start), facts: (p: Position) => p.facts };
  const goals = points.filter(({ id }) => !reached.has(id));
  let first = winning[0];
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
      // The routes there are, and those a seal closes: the last way to a goal may be one sealed.
      {
        spaceId: start.spaceId,
        route: [],
        step: "start",
        goals,
        routes: ordinaryRoutes(definition, graph, order, limit, tests),
      },
    );
  }
  const routes = ordinaryRoutes(definition, graph, order, limit, tests);
  const trap = trappedAt(policy, start, winning, graph, order, "game", routes);
  if (trap) return trap;
  if (tests) {
    // Without an app that runs the tests, every one takes its fair result: that play must win too.
    const fair = explore(policy, () => world.start(issuer), "complete", limit);
    if (!fair.complete) return tooLarge(fair.positions);
    first = fair.winning[0];
    if (!first)
      return failed(
        {
          code: "UNREACHABLE_GOAL",
          path: "game.skillTests",
          message: "Without an app that runs the tests of skill, the game cannot be won.",
        },
        { spaceId: fair.start.spaceId, route: [], step: "start", goals: [], routes },
      );
    const fairGraph = { ...ordinaryGraph(policy, fair.start), facts: (p: Position) => p.facts };
    const fairTrap = trappedAt(
      policy,
      fair.start,
      fair.winning,
      fairGraph,
      order,
      "game.skillTests",
      routes,
    );
    if (fairTrap) return fairTrap;
  }
  if ((policy.game?.visitors?.maximum ?? 1) === 1)
    return succeed({ walkthrough: first.route, routes });
  return withRoutes(
    checkSharedPlay(world, issuer, policy, first.route, limit) ?? tooLarge(limit),
    routes,
  );
}

/** The first position whose shortest arrival leaves too few turns to win from it, as a refusal. */
function trappedAt(
  policy: PrivateGameDefinition["policy"],
  start: Position,
  winning: Position[],
  graph: Graph<Position> & { facts(node: Position): readonly string[] },
  order: readonly Goal[],
  path: string,
  routes: ReturnType<typeof report>,
) {
  assignDistances(winning);
  // A position is trapped when even its shortest arrival leaves too few turns to win from it.
  // Later arrivals through a cycle only waste turns the player chose to spend.
  const trapped = (position: Position) =>
    position.route.length + position.remaining > SCENARIO_LIMITS.steps;
  const seen = new Set<Position>([start]);
  for (const position of seen) for (const { target } of position.moves) seen.add(target);
  const position = [...seen].find(trapped);
  if (!position) return undefined;
  const step = position.route.at(-1);
  const how = (before: Position, after: Position) =>
    trapHow(graph, order, before, after, ordinaryFactWords(policy));
  const traps = trapsOf(seen, graph, trapped, how, (before, action) => ({
    key: JSON.stringify([before.spaceId, action]),
    report: { spaceId: before.spaceId, step: action, route: [...before.route, action] },
  }));
  return failed(
    {
      code: "TRAPPED",
      path,
      message: "No winning continuation from this position.",
    },
    {
      spaceId: position.spaceId,
      route: position.route,
      step: step ?? "start",
      goals: [],
      ...(step && { how: how(position.previous[0]!, position) }),
      traps,
      routes,
    },
  );
}

/** Adds the route report to a successful outcome. */
function withRoutes(outcome: Outcome, routes: ReturnType<typeof report>) {
  return outcome.status === "ok" ? succeed({ ...(outcome.result as object), routes }) : outcome;
}

/**
 * The routes to each goal and, when fastenings are sealed, those the seals close: the same world
 * searched again with every seal lifted, under the same limit.
 */
function ordinaryRoutes(
  definition: PrivateGameDefinition,
  graph: Graph<Position>,
  order: readonly Goal[],
  limit: number,
  /** Whether the search claimed each good and poor try, as an app that runs tests of skill may. */
  tries = false,
) {
  const found = findRoutes(graph, order, limit);
  const fastenings = definition.policy.game?.fastenings ?? [];
  const seals = new Set(fastenings.flatMap(({ id, sealed }) => (sealed ? [id] : [])));
  if (!seals.size) return report([found]);
  // What a seal closes is known only against every route with it: an incomplete search lists none.
  if (!found.complete) return report([found], []);
  const lifted: PrivateGameDefinition = {
    ...definition,
    policy: {
      ...definition.policy,
      game: {
        ...definition.policy.game,
        fastenings: fastenings.map(({ sealed: _sealed, ...fastening }) => fastening),
      },
    },
  };
  const world = createPrivateGameWorld(lifted, issuer);
  const search = explore(lifted.policy, () => world.start(issuer), "complete", limit, tries);
  if (!search.complete)
    return report([found, { goals: [], complete: false, checked: search.positions }], []);
  const open = findRoutes(ordinaryGraph(lifted.policy, search.start), order, limit);
  return report([found, open], sealedRoutes(found, open, seals));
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
  next: { action: ExpeditionAction; target: ExpeditionPosition }[];
}

/** Check all physical turns, including accepting every fatal confirmation. */
function checkExpedition(
  game: ReturnType<ReturnType<typeof createPrivateGameWorld>["expedition"]>,
  limit: number,
) {
  const positions = new Map<string, ExpeditionPosition>();
  const winning: ExpeditionPosition[] = [];
  const deaths: Partial<Record<ExpeditionAction, number>> = {};
  const recoveries = new Set<ExpeditionPosition>();

  function visit(state: ExpeditionState, route: ExpeditionAction[]) {
    const key = canonicalSerialize(state);
    const known = positions.get(key);
    if (known) return known;
    if (positions.size >= limit) return undefined;
    const position: ExpeditionPosition = {
      state,
      route,
      previous: [],
      next: [],
      remaining: state.won ? 0 : Infinity,
    };
    positions.set(key, position);
    if (state.won) winning.push(position);
    return position;
  }

  const start = visit(game.initial(), [])!;
  for (const position of positions.values()) {
    for (const action of game.actions(position.state)) {
      const turn = game.turn(position.state, action)!;
      const target = visit(turn.state, [...position.route, action]);
      if (!target) return tooLarge(positions.size);
      target.previous.push(position);
      position.next.push({ action, target });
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
  // An expedition has no ways past: its one route needs nothing opened.
  const routes = findRoutes(
    {
      start,
      goals: ({ state }) => (state.won ? ["win"] : []),
      edges: ({ next }) => next.map(({ action, target }) => ({ to: target, act: action })),
    },
    [victory],
    limit,
  );
  return succeed({
    walkthrough: first.route,
    positions: positions.size,
    deaths,
    recoveries: recoveries.size,
    routes: report([routes]),
  });
}

interface CavePosition extends SearchPosition {
  state: CaveState;
  previous: CavePosition[];
  next: { action: string; target: CavePosition }[];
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

function checkCave(
  game: Cave,
  policy: PrivateGameDefinition["policy"],
  hermitRoom: string,
  limit: number,
) {
  const rules: Rules = policy.game!.cave!;
  const home = policy.entrySpaceId;
  const positions = new Map<number | string, CavePosition>();
  const winning: CavePosition[] = [];
  function visit(state: CaveState, action?: string) {
    const key = game.key(state);
    const known = positions.get(key);
    if (known) return known;
    if (positions.size >= limit) return undefined;
    const position: CavePosition = {
      state,
      action,
      previous: [],
      next: [],
      remaining: state.won ? 0 : Infinity,
    };
    positions.set(key, position);
    if (state.won) winning.push(position);
    return position;
  }

  const start = visit(game.initial())!;
  for (const position of positions.values()) {
    for (const { state, action } of game.transitions(position.state)) {
      const target = visit(state, action);
      if (!target) return tooLarge(positions.size);
      if (target.previous.at(-1) !== position) target.previous.push(position);
      position.next.push({ action, target });
    }
  }
  const graph = {
    start,
    goals: ({ state }: CavePosition) => (state.won ? ["win"] : []),
    edges: ({ state, next }: CavePosition) =>
      next.map(({ action, target }) => ({
        to: target,
        act: action,
        way: caveWay(policy, state, action, target.state),
      })),
    facts: ({ state }: CavePosition) => caveFacts(policy, state),
  };
  const routes = report([findRoutes(graph, [victory], limit)]);

  const first = winning[0];
  if (!first)
    return failed({
      code: "UNREACHABLE_GOAL",
      path: "game.cave",
      message: "The treasures cannot all be brought home.",
    });
  assignDistances(winning);
  const trapped = (position: CavePosition) => position.remaining === Infinity;
  const position = [...positions.values()].find(trapped);
  if (position) {
    const how = (before: CavePosition, after: CavePosition) =>
      trapHow(graph, [victory], before, after, caveFactWords(policy));
    const traps = trapsOf(positions.values(), graph, trapped, how, (before, action) => ({
      key: JSON.stringify([graph.facts(before)[0], action]),
      report: { step: action, route: [...caveRoute(before), action] },
    }));
    return failed(
      {
        code: "TRAPPED",
        path: "game.cave",
        message: "No winning continuation from this position.",
      },
      {
        state: position.state,
        route: caveRoute(position),
        ...(position.action !== undefined && {
          step: position.action,
          how: how(position.previous[0]!, position),
        }),
        traps,
        routes,
      },
    );
  }
  const walkthrough = caveRoute(first);
  if (rules.renewal === "per-visitor") {
    const board = caveGames(game, issuer).shared("game-check");
    const visitor = (id: string) => board.visitor(decodeOpaqueId(id, "SubjectId"));
    const firstVisitor = visitor("first");
    const wins = (player: typeof firstVisitor) => {
      const { won, credit } = player.view();
      return won && credit === rules.treasures.length;
    };
    function arrives(id: string) {
      const player = visitor(id);
      return (
        !player.view().won && walkthrough.every((action) => player.act(action).ok) && wins(player)
      );
    }

    // Pause just before the final deposit, with the first visitor holding treasure.
    const midGame =
      walkthrough.slice(0, -1).every((action) => firstVisitor.act(action).ok) &&
      !firstVisitor.view().won &&
      arrives("mid-game");
    const afterWin =
      midGame &&
      firstVisitor.act(walkthrough.at(-1)!).ok &&
      wins(firstVisitor) &&
      arrives("after-win") &&
      wins(firstVisitor) &&
      wins(visitor("mid-game"));
    const shared = { midGame, afterWin };
    if (!afterWin)
      return failed(
        {
          code: "UNPROVEN_RECOVERY",
          path: "game.cave.renewal",
          message: "Cannot verify independent victories for arriving visitors.",
        },
        { shared },
      );
    return succeed({ walkthrough, positions: positions.size, shared, routes });
  }
  const { shared, recoveries, complete } = exploreShared(game, rules, home, hermitRoom, limit);
  if (!complete) return tooLarge(shared.boards);
  // Report failures closest to a completed game first.
  const deposits = (s: CaveState) =>
    s.locations.filter((slot) => typeof slot === "object" && "credit" in slot).length;
  for (const state of [...recoveries.values()].sort((a, b) => deposits(b) - deposits(a))) {
    const finishes = canFinish(game, state, positions, limit);
    if (finishes === undefined) return tooLarge(limit);
    if (!finishes)
      return failed(
        {
          code: "UNPROVEN_RECOVERY",
          path: "game.cave",
          message: "Cannot guarantee victory after shared recall.",
        },
        { state },
      );
  }
  return succeed({ walkthrough, positions: positions.size, shared, routes });
}

/** Whether some route from `start` wins, or undefined past `limit` positions. */
function canFinish(
  game: Cave,
  start: CaveState,
  proven: Map<number | string, CavePosition>,
  limit: number,
) {
  const queue = new Map([[game.key(start), start]]);
  for (const [key, board] of queue) {
    if (board.won || proven.has(key)) return true;
    for (const { state } of game.transitions(board)) {
      const next = game.key(state);
      if (queue.has(next)) continue;
      if (queue.size >= limit) return undefined;
      queue.set(next, state);
    }
  }
  return false;
}
