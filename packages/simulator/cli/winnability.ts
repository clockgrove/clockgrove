import {
  createPrivateGameWorld,
  type GameAction,
  type PrivateGameDefinition,
  SCENARIO_LIMITS,
} from "../src/index.js";
import { explore, type Position } from "../src/walkthrough.js";
import { failed, succeed } from "./envelope.js";

interface Trail {
  action: GameAction;
  prior: Trail | undefined;
}

export function checkWinnability(definition: PrivateGameDefinition) {
  const { win, points = [] } = definition.policy.game ?? {};
  if (!win)
    return failed({
      code: "INVALID_GAME",
      path: "game.win",
      message: "The visitor policy needs a winning event or required points.",
    });
  const issuer = { issue: () => ({ gameId: "game-check", guestId: "guest-check" }) };
  const world = createPrivateGameWorld(definition, issuer);
  const { start, winning, reached } = explore(
    definition.policy,
    () => world.start(issuer),
    "complete",
  );

  const goals = points.filter(({ id }) => !reached.has(id));
  const first = winning[0];
  if (!first || goals.length) {
    if (!first && !("points" in win)) goals.push({ id: "win", when: win });
    if (!goals.length && "points" in win)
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

  // Multi-source reverse BFS assigns the minimum number of turns to any win.
  for (const position of winning) {
    for (const previous of position.previous) {
      if (previous.remaining !== Infinity) continue;
      previous.remaining = position.remaining + 1;
      winning.push(previous);
    }
  }
  // Transitions repeat across turns, but a later arrival may leave too few turns to win.
  let arrivals = new Map<Position, Trail | undefined>([[start, undefined]]);
  for (let turn = 1; arrivals.size && turn <= SCENARIO_LIMITS.steps; turn++) {
    const next = new Map<Position, Trail>();
    for (const [position, prior] of arrivals) {
      for (const { action, target } of position.moves) {
        if (turn + target.remaining > SCENARIO_LIMITS.steps) {
          const route = [action];
          for (let trail = prior; trail; trail = trail.prior) route.push(trail.action);
          return failed(
            {
              code: "TRAPPED",
              path: "game",
              message: "No winning continuation from this position.",
            },
            { spaceId: target.spaceId, route: route.reverse(), step: action, goals: [] },
          );
        }
        if (!next.has(target)) next.set(target, { action, prior });
      }
    }
    arrivals = next;
  }
  return succeed({ walkthrough: first.route });
}
