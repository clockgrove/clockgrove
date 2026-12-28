// test-tier: 1
// test-seconds: 20
// test-claim: A flood, a supported account, a resident card turn and mutual consent survive journal replay.
// test-reason: Guest views, game decisions and the saved history must agree on the local PostgreSQL Worker.
import { expect, it } from "vitest";
import { facts, hall, hammer, journey, keeper } from "./living-play.js";

const game = {
  id: "case",
  name: "Case",
  about: "Play.",
  players: { min: 1, max: 2 },
  start: { on: "players" },
};
const ending = { id: "won", name: "Won", how: "Win.", says: "Won.", result: "win", others: "loss" };
const begin = { kind: "game-start", game: game.id };
it("cites the first arrival after the flood", async (ctx) => {
  const gauge = { deepAt: 1, level: 0, every: 1, driver: "rise" };
  const { act, see, ada, replays } = await journey(ctx, {
    policy: {
      livingOnly: true,
      notebook: true,
      waters: [
        { ...gauge, spaceId: hall, levels: ["Dry.", "Flooded."] },
        { ...gauge, spaceId: "beacon.tower", levels: ["Dust.", "Rain."] },
      ],
      games: [
        {
          ...game,
          question: [{ ask: "Who arrived first?", answer: "person", event: "joined" }],
          endings: [{ ...ending, when: { is: "account-held" } }],
        },
      ],
    },
  });
  expect(ada.look.waterLevels).toEqual([{ level: 0, description: "Dry." }]);
  const citation = (await see("play_notebook")).entries[0].eventId;
  await act(begin);
  const gameId = (await see("play_games")).playing[0].id;
  expect((await act({ kind: "sleep", minutes: 1 })).waterLevels).toEqual([
    { level: 1, description: "Flooded." },
  ]);
  await act({ kind: "game-account", gameId, answers: [{ answer: ada.personaId, citation }] });
  expect((await see("play_games")).ended[0]).toMatchObject({
    ending: "won",
    players: [{ you: true, result: "win" }],
  });
  await replays();
});
it("defends against the keeper’s attack card", async (ctx) => {
  const cards = ["red", "blue"];
  const holdingId = "deck";
  const lay = (pieceIds: string[], pileId: string) => ({
    kind: "lay",
    holdingId,
    pileId,
    pieceIds,
  });
  const { act, see, replays } = await journey(ctx, {
    policy: {
      livingOnly: true,
      steppedOutBody: "out",
      holdings: [
        {
          id: holdingId,
          stream: "weather",
          game: game.id,
          deal: 1,
          outside: "count",
          pieces: cards.map((id) => ({ id, name: id })),
          piles: ["defend", "attack"].map((id) => ({ id, face: "up" })),
        },
      ],
      games: [
        {
          ...game,
          turns: {
            pieces: cards,
            acts: ["lay"],
            leaveOnExit: false,
            characters: [
              {
                actorId: keeper,
                fallback: ["lay"],
                moves: cards.map((id) => ({
                  type: "visitor.commons",
                  payload: { action: lay([id], "attack") },
                })),
              },
            ],
            phases: [{ id: "duel", rule: "ordered", end: { count: 1 } }],
          },
          endings: [
            {
              ...ending,
              when: {
                is: "any",
                of: cards.map((piece) => ({ is: "player-laid", piece, pile: "attack" })),
              },
            },
          ],
        },
      ],
    },
  });
  await act(begin);
  const gameId = (await see("play_games")).playing[0].id;
  const [piece] = (await see()).look.holding.pieces;
  await act({ ...lay([piece.id], "defend"), gameId });
  expect((await see("play_games")).ended[0]).toMatchObject({
    ending: "won",
    players: [
      { you: true, result: "loss" },
      { id: keeper, result: "win" },
    ],
  });
  await replays();
});
it("requires both players to agree before a blow lands", async (ctx) => {
  const { run, act, see, replays } = await journey(ctx, {
    facts: facts(hammer, { mass: 3000, material: "iron" }),
    policy: {
      livingOnly: true,
      carrying: true,
      actLengths: { use: 0, pickup: 0 },
      game: { harm: true, visitors: { maximum: 2 } },
      playerNeeds: { harmSteps: { blow: 1500 } },
    },
  });
  const ben = await run("play_join", { name: "Ben" });
  const agree = { kind: "harm-agreement", choice: "present" };
  const strike = { kind: "strike", toolId: hammer, targetId: ben.personaId };
  await act(agree, undefined, ben.token);
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act(strike, "no-harm");
  const health = async () => (await see("play_look", ben.token)).look.condition.health;
  expect(await health()).toBe(10000);
  await act(agree);
  await act(strike);
  expect(await health()).toBe(8500);
  await replays();
});
