import { decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalSerialize, visitorDark, visitorItem } from "@clockgrove/kernel";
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
  const { points = [], win } = policy.game ?? {};
  const facts = points.map(({ when }) => when);
  if (win && "kind" in win) facts.push(win);
  for (const kind of ["listen", "touch"] as const) {
    if (
      policy.entities.some((item) => item.discoverBy === kind) ||
      facts.some((fact) => fact.kind === "sensed" && fact.sense === kind)
    )
      yield { kind };
  }
  const visitor = {
    personaId: decodeOpaqueId(snapshot.guestId, "WorldPersonaId"),
    senses: snapshot.senses,
  };
  const lit = !visitorDark(policy, snapshot.spaceId, snapshot.state, snapshot.senses);
  const local = snapshot.state.entities.flatMap((entity) => {
    if (entity.spaceId !== snapshot.spaceId) return [];
    const item = policy.entities.find(({ id }) => id === entity.objectId);
    if (!item || (item.group && lit)) return [];
    const view = visitorItem(policy, visitor, item, lit);
    return view ? [{ entity, item, objectId: view.id }] : [];
  });
  for (const { entity, item, objectId } of local) {
    const held = snapshot.inventory.includes(objectId);
    if (entity.containment?.kind === "object") {
      yield { kind: held ? "drop" : "pickup", objectId };
    }
    if (item.light) {
      for (const kind of ["light", "extinguish"] as const) {
        if (
          snapshot.senses.burning.includes(entity.objectId) === (kind === "extinguish") ||
          facts.some((fact) => fact.kind === "sensed" && fact.sense === kind)
        )
          yield { kind, target: objectId };
      }
    }
    if (held) {
      for (const { objectId: containerId } of local) {
        if (objectId !== containerId) yield { kind: "put", objectId, containerId };
      }
    }
    for (const use of item.toolUses ?? []) {
      for (const { objectId: targetId, item: target } of local) {
        if (target.visitorUses?.includes(use))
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
  const positions = new Map<string, Position>();
  const reached = new Set<string>();
  const winning: Position[] = [];

  function visit(snapshot: Snapshot, route: GameAction[]) {
    const { spaceId, state, inventory, earned, outcome } = snapshot;
    // Journal offsets and point order cannot affect a turn.
    const key = canonicalSerialize([
      spaceId,
      state.entities,
      snapshot.senses,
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
