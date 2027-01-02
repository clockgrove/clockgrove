/** A game that starts with its world and is played in sealed rounds of moves, then in `after`. */
export const roundsGame = (piece: string, night: object = {}, after: readonly object[] = []) => {
  const sealed = {
    ...{ id: "night", rule: "sealed", from: "everyone", conflicts: "none", missing: "hold" },
    ...{ orders: { most: 1, kinds: ["move"] }, lengthMs: 600_000, advance: false, ...night },
  };
  const when = { is: "elapsed", ms: 9_000_000_000 };
  return {
    ...{ id: "valleys", name: "Valleys", about: "Orders in secret.", start: { on: "world" } },
    players: { min: 1, max: 2 },
    turns: { acts: ["move"], pieces: [piece], leaveOnExit: false, phases: [sealed, ...after] },
    endings: [{ id: "late", name: "Late", how: "Wait.", says: "Late.", when, result: "neither" }],
  };
};
