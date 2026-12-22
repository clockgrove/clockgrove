import type { bindCave, CaveState } from "../src/cave.js";

interface Position {
  state: CaveState;
  distance: number;
  previous: { from: Position; action: string } | undefined;
  incoming: Action[];
}

interface Action {
  from: Position;
  unresolved: number;
}

export function caveStrategy(game: ReturnType<typeof bindCave>, limit = Infinity) {
  const positions = new Map<string, Position>();
  const forced: Position[] = [];
  function visit(state: CaveState, previous?: Position["previous"]) {
    const key = game.position(state);
    const known = positions.get(key);
    if (known) return known;
    if (positions.size >= limit) return undefined;
    const position: Position = {
      state,
      distance: state.won ? 0 : Infinity,
      previous,
      incoming: [],
    };
    positions.set(key, position);
    if (state.won) forced.push(position);
    return position;
  }

  const start = visit(game.initial())!;
  for (const from of positions.values()) {
    for (const { action, outcomes } of game.responses(from.state)) {
      const choice = { from, unresolved: outcomes.length };
      for (const state of outcomes) {
        const target = visit(state, { from, action });
        if (!target) return { tooLarge: positions.size } as const;
        target.incoming.push(choice);
      }
    }
  }

  // FIFO resolves positions in increasing distance. An action is safe only
  // when its last (furthest) reply resolves. The first safe action minimizes
  // that worst case. Cycles without a forced exit stay at infinity.
  for (const target of forced) {
    for (const choice of target.incoming) {
      const { from } = choice;
      if (--choice.unresolved === 0 && from.distance === Infinity) {
        from.distance = target.distance + 1;
        forced.push(from);
      }
    }
  }

  for (const position of positions.values()) {
    if (position.distance !== Infinity) continue;
    const route: string[] = [];
    let current = position;
    while (current.previous) {
      route.push(current.previous.action);
      current = current.previous.from;
    }
    return { trapped: true, state: position.state, route: route.reverse() } as const;
  }
  return { trapped: false, turns: start.distance, positions: positions.size } as const;
}
