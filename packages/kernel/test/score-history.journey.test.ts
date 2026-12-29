// test-tier: 0
// test-seconds: 1
// test-claim: Repeated points reconcile after eviction and each game contributes its own total to a series.
import {
  applyGameFact,
  type GameDeclaration,
  type GamesState,
  validateGamesState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { decideGame, gamesView, settleGames } from "../src/index.js";

const player = { principalId: "a", worldMembershipId: "b", personaId: "ada" };
const visitors = [{ ...player, spaceId: "hall" }];
const result = { name: "Done", says: "Done", result: "neither", others: "neither" } as const;
const game: GameDeclaration = {
  id: "run",
  name: "Run",
  about: "Run",
  players: { min: 1, max: 1 },
  start: { on: "players" },
  atOnce: 1,
  score: {
    name: "Steps",
    carry: { games: 3 },
    points: [{ id: "step", when: { is: "acted", act: "move" }, worth: 2, repeat: true }],
  },
  endings: [],
  givingUp: result,
  agreeing: result,
};
function series() {
  let games: GamesState | undefined;
  return (steps: number) => {
    const start = decideGame(
      [game],
      games,
      { ...player, roles: [], visitors },
      { kind: "game-start", game: "run" },
    );
    if (!start.ok) throw Error(start.code);
    games = applyGameFact(games, start.fact, 0n);
    const settle = (time: number, move: boolean) => {
      games = settleGames(
        [game],
        games,
        {
          visitors,
          time: BigInt(time),
          thing: () => undefined,
          holds: () => false,
          evidence: move ? [{ ...player, is: "acted", act: "move" }] : [],
        },
        { from: 0n, actor: player, happened: () => undefined, mayStop: false },
        () => undefined,
      ).games;
    };
    for (let i = 1; i <= steps; i++) settle(i, true);
    const gameId = games.open[0]!.gameId;
    const agree = decideGame(
      [game],
      games,
      { ...player, roles: [], visitors },
      { kind: "game-agree", gameId },
    );
    if (!agree.ok) throw Error(agree.code);
    games = applyGameFact(games, agree.fact, BigInt(steps));
    settle(steps, false);
    validateGamesState(games!);
    return gamesView(
      [game],
      games,
      player,
      (id) => id,
      () => undefined,
    ).ended.at(-1)!;
  };
}
it("reconciles a long game after discarding old awards", () => {
  const { score } = series()(200);
  expect(score).toMatchObject({ yours: 400, truncated: true });
  expect(score!.changes.length).toBeLessThan(200);
  expect(score!.changes.at(-1)).toMatchObject({ at: "200", worth: 2 });
  expect(score!.unseenWorth).toBe(400 - 2 * score!.changes.length);
});
it("names all three games in a carried score", () => {
  const play = series();
  play(1);
  play(3);
  expect(play(2).table).toMatchObject({
    complete: true,
    scores: [
      {
        score: 12,
        parts: [
          { fromGameId: "game-1", worth: 2 },
          { fromGameId: "game-2", worth: 6 },
          { fromGameId: "game-3", worth: 4 },
        ],
      },
    ],
  });
});
