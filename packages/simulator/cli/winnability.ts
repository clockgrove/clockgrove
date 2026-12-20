import {
  createPrivateGameWorld,
  type PrivateGameDefinition,
  SCENARIO_LIMITS,
} from "../src/index.js";
import { explore, type Position } from "../src/walkthrough.js";
import { failed, succeed } from "./envelope.js";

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
