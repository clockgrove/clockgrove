// test-tier: 0
// test-seconds: 1
// test-claim: Even the right guess fails with an empty notebook. Leaving takes one's evidence away. The dead
//   are people still.
import {
  applyGameFact,
  type GameDeclaration,
  type GamePerson,
  type GamesState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { decideGame, namedForAccount } from "../src/index.js";

const question = [
  { ask: "Who?", event: "pickup", answer: "person" },
  { ask: "What?", event: "pickup", answer: "thing" },
  { ask: "Where?", event: "pickup", answer: "place" },
] as const;
const end = { name: "Over", says: "Over.", result: "neither", others: "neither" } as const;
const game: GameDeclaration = {
  id: "visit",
  name: "Visit",
  about: "Visits",
  start: { on: "world" },
  atOnce: 1,
  players: { min: 1, max: 3 },
  endings: [],
  agreeing: end,
  givingUp: end,
  question,
};
const visitor = (id: string) => ({ principalId: id, personaId: id, worldMembershipId: id });
const one = visitor("one");
const two = visitor("two");
const gameId = "game-1";
const start = (...players: GamePerson[]) =>
  applyGameFact(
    undefined,
    { action: "game-start", gameId, game: game.id, players, begins: true },
    0n,
  );
const vote = (
  games: GamesState,
  person: GamePerson,
  learned: string[],
  answers = ["one", "cup", "hall"],
  away: GamePerson[] = [],
) => {
  const decision = decideGame(
    [game],
    games,
    { ...person, roles: [], visitors: [] },
    {
      kind: "game-account",
      gameId,
      answers: answers.map((answer) => ({ answer, citation: "seen" })),
    },
    {
      head: 1n,
      claims: question,
      learned,
      away,
      record: ["one", "cup", "hall"].map((answer) => ({ answer, causes: ["pickup", "seen"] })),
    },
  );
  if (!decision.ok || decision.fact.action !== "game-account")
    throw new Error("expected a confirmation");
  return decision.fact;
};

it("rejects every possible account with an empty notebook", () => {
  const games = start(one);
  for (const actor of ["one", "two"])
    for (const thing of ["cup", "plate"])
      for (const place of ["hall", "garden"])
        expect(vote(games, one, [], [actor, thing, place]).held).toBe(false);
  expect(vote(games, one, ["seen"]).held).toBe(true);
});

it("counts only the remaining players' confirmations and citations", () => {
  for (const witness of [one, two]) {
    let games = start(one, two, visitor("three"));
    for (const player of [one, two]) {
      const fact = vote(games, player, player === witness ? ["seen"] : []);
      expect(fact.held).toBeUndefined();
      games = applyGameFact(games, fact, 0n);
    }
    for (const player of [two, visitor("three")])
      games = applyGameFact(games, { action: "game-give-up", gameId, ...player }, 0n);
    expect(games.open[0]?.accountHeld).toBe(witness === one);
  }
});

it("asks nobody who is out of play to agree", () => {
  const games = start(one, two);
  expect(vote(games, one, ["seen"]).held).toBeUndefined();
  expect(vote(games, one, ["seen"], undefined, [two]).held).toBe(true);
});

it("names a person of the record whether or not they are still alive", () => {
  const someone = (status: string) =>
    [{ objectId: "miller", conversationMode: "cognitive", lifecycle: { status } }] as never;
  for (const status of ["alive", "dead"]) {
    expect(namedForAccount(someone(status), "miller", "person")).toBe("miller");
    expect(namedForAccount(someone(status), "miller", "thing")).toBeNull();
  }
});
