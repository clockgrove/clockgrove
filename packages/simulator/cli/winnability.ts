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
import { failed, succeed } from "./envelope.js";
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
    return checkCave(game, cave, definition.policy.entrySpaceId, hermit.spaceId, limit);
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
      { spaceId: start.spaceId, route: [], step: "start", goals },
    );
  }
  const trap = trapped(start, winning, "game");
  if (trap) return trap;
  if (tests) {
    // Without an app that runs the tests, every one takes its fair result: that play must win too.
    const fair = explore(definition.policy, () => world.start(issuer), "complete", limit);
    if (!fair.complete) return tooLarge(fair.positions);
    first = fair.winning[0];
    if (!first)
      return failed(
        {
          code: "UNREACHABLE_GOAL",
          path: "game.skillTests",
          message: "Without an app that runs the tests of skill, the game cannot be won.",
        },
        { spaceId: fair.start.spaceId, route: [], step: "start", goals: [] },
      );
    const fairTrap = trapped(fair.start, fair.winning, "game.skillTests");
    if (fairTrap) return fairTrap;
  }
  if ((definition.policy.game?.visitors?.maximum ?? 1) === 1)
    return succeed({ walkthrough: first.route });
  return checkSharedPlay(world, issuer, definition.policy, first.route, limit) ?? tooLarge(limit);
}

/** The first position whose shortest arrival leaves too few turns to win from it, as a refusal. */
function trapped(start: Position, winning: Position[], path: string) {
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
          path,
          message: "No winning continuation from this position.",
        },
        { spaceId: position.spaceId, route: position.route, step: step ?? "start", goals: [] },
      );
    }
    for (const { target } of position.moves) seen.add(target);
  }
  return undefined;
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
      if (!target) return tooLarge(positions.size);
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

function checkCave(game: Cave, rules: Rules, home: string, hermitRoom: string, limit: number) {
  const positions = new Map<string, CavePosition>();
  const winning: CavePosition[] = [];
  function visit(state: CaveState, action?: string) {
    const key = game.position(state);
    const known = positions.get(key);
    if (known) return known;
    if (positions.size >= limit) return undefined;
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
      if (!target) return tooLarge(positions.size);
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
    return succeed({ walkthrough, positions: positions.size, shared });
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
  return succeed({ walkthrough, positions: positions.size, shared });
}

/** Whether some route from `start` wins, or undefined past `limit` positions. */
function canFinish(game: Cave, start: CaveState, proven: Map<string, CavePosition>, limit: number) {
  const queue = new Map([[game.position(start), start]]);
  for (const [key, board] of queue) {
    if (board.won || proven.has(key)) return true;
    for (const { state } of game.transitions(board)) {
      const next = game.position(state);
      if (queue.has(next)) continue;
      if (queue.size >= limit) return undefined;
      queue.set(next, state);
    }
  }
  return false;
}
