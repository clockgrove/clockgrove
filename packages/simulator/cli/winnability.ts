import { canonicalSerialize } from "@clockgrove/kernel";
import {
  createPrivateGameWorld,
  type GameAction,
  type PrivateGameDefinition,
  SCENARIO_LIMITS,
} from "../src/index.js";
import { failed, succeed } from "./envelope.js";

type Game = ReturnType<ReturnType<typeof createPrivateGameWorld>["start"]>;
type Snapshot = ReturnType<Game["snapshot"]>;

function* actions(
  policy: PrivateGameDefinition["policy"],
  snapshot: Snapshot,
): Generator<GameAction> {
  const room = policy.spaces.find(({ id }) => id === snapshot.spaceId)!;
  for (const { name } of room.exits) yield { kind: "move", exit: name };
  const local = snapshot.state.entities.filter(({ spaceId }) => spaceId === snapshot.spaceId);
  for (const { objectId, containment } of local) {
    if (containment?.kind === "object") {
      yield { kind: snapshot.inventory.includes(objectId) ? "drop" : "pickup", objectId };
    }
    const tool = policy.entities.find(({ id }) => id === objectId);
    for (const use of tool?.toolUses ?? []) {
      for (const { objectId: targetId } of local) {
        const target = policy.entities.find(({ id }) => id === targetId);
        if (target?.visitorUses?.includes(use))
          yield { kind: "use", use, toolId: objectId, targetId };
      }
    }
  }
}

interface Position {
  spaceId: string;
  route: GameAction[];
  previous: Position[];
  moves: { action: GameAction; target: Position }[];
  remaining: number;
}

interface Trail {
  action: GameAction;
  prior: Trail | undefined;
}

export function checkWinnability(
  definition: PrivateGameDefinition & { win: NonNullable<PrivateGameDefinition["win"]> },
) {
  const issuer = { issue: () => ({ gameId: "game-check", guestId: "guest-check" }) };
  const world = createPrivateGameWorld(definition, issuer);
  const positions = new Map<string, Position>();
  const reached = new Set<string>();
  const winning: Position[] = [];

  function visit(snapshot: Snapshot, route: GameAction[]) {
    const { spaceId, state, inventory, earned, outcome } = snapshot;
    // Only entities change in private games. Journal offsets and point order cannot affect a turn.
    const key = canonicalSerialize([
      spaceId,
      state.entities,
      [...inventory].sort(),
      earned.map(({ id }) => id).sort(),
      outcome,
    ]);
    const known = positions.get(key);
    if (known) return known;
    for (const point of earned) reached.add(point.id);
    const position: Position = {
      spaceId,
      route,
      previous: [],
      moves: [],
      remaining: outcome === "won" ? 0 : Infinity,
    };
    positions.set(key, position);
    if (outcome === "won") winning.push(position);
    return position;
  }

  // Map iteration picks up newly discovered positions in BFS order, so first arrival is shortest.
  const start = visit(world.start(issuer).snapshot(), []);
  for (const position of positions.values()) {
    if (!position.remaining || position.route.length >= SCENARIO_LIMITS.steps) continue;
    const game = world.start(issuer);
    for (const action of position.route) game.act(action);
    for (const action of actions(definition.policy, game.snapshot())) {
      if (game.act(action).refusal) continue;
      const target = visit(game.snapshot(), [...position.route, action]);
      target.previous.push(position);
      position.moves.push({ action, target });
      game.undo();
    }
  }

  const { win, points = [] } = definition;
  const goals = points.filter(({ id }) => !reached.has(id));
  const first = winning[0];
  if (!first || goals.length) {
    if (!first && !("points" in win)) goals.push({ id: "win", when: win });
    if (!goals.length && "points" in win)
      goals.push(...points.filter(({ id }) => win.points.includes(id)));
    return failed(
      {
        code: "UNREACHABLE_GOAL",
        path: "game.json",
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
              path: "game.json",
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
