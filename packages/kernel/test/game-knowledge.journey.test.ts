// test-tier: 0
// test-seconds: 1
// test-claim: Only a game opted in at start and actually played records knowledge access on its ending.
import { applyGameFact, gameFactOf, validateGamesState } from "@clockgrove/domain";
import { parseVisitorPolicy, VISITOR_POLICY_TYPE } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { decideGame, settleGames } from "../src/index.js";

function policy(revealKnowledge?: unknown, min = 1) {
  return parseVisitorPolicy({
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId: "hall",
    spaces: [{ id: "hall", name: "Hall", description: "A hall.", exits: [] }],
    entities: [],
    games: [
      {
        id: "race",
        name: "Race",
        about: "Race the clock.",
        players: { min, max: 2 },
        start: { on: "players" },
        ...(revealKnowledge !== undefined && { revealKnowledge }),
        endings: [
          {
            id: "late",
            name: "Late",
            how: "Time runs out.",
            says: "Too late.",
            result: "loss",
            when: { is: "elapsed", ms: 1 },
          },
        ],
      },
    ],
  }).games!;
}

it("pins knowledge access at start and replays it even after an early ending", () => {
  expect(() => policy("true")).toThrow();
  const player = { principalId: "a", personaId: "b", worldMembershipId: "c" };
  const visitors = [{ ...player, spaceId: "hall" }];
  const actor = { ...player, roles: [], visitors };
  for (const [flag, min, ending, allowed] of [
    [undefined, 1, "late", false],
    [false, 1, "late", false],
    [true, 2, "gave-up", false],
    [true, 1, "gave-up", true],
    [true, 1, "agreed", true],
    [true, 1, "late", true],
  ] as const) {
    const declared = policy(flag, min);
    const start = decideGame(declared, undefined, actor, { kind: "game-start", game: "race" });
    if (!start.ok) throw new Error(start.code);
    const { gameId } = start.fact;
    let games = applyGameFact(undefined, gameFactOf(start.fact)!, 0n);
    validateGamesState(games);
    const changed = policy(!flag, min);
    if (ending !== "late") {
      const stop = decideGame(changed, games, actor, {
        kind: ending === "agreed" ? "game-agree" : "game-give-up",
        gameId,
      });
      if (!stop.ok) throw new Error(stop.code);
      games = applyGameFact(games, stop.fact, 0n);
    }
    const { facts } = settleGames(
      changed,
      games,
      { time: 1n, visitors, thing: () => undefined, holds: () => false },
      { from: 0n, happened: () => undefined, mayStop: false },
      () => undefined,
    );
    expect(facts).toHaveLength(1);
    const replay = applyGameFact(games, gameFactOf(facts[0])!, 1n);
    validateGamesState(replay);
    expect(replay.ended[0]?.ending).toBe(ending);
    expect(replay.ended[0]?.revealKnowledge).toBe(allowed ? true : undefined);
  }
});
