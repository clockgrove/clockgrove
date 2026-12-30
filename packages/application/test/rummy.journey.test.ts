// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: Two players lay, extend, score and retrieve a rummy meld, with private ordered draws,
//   atomic named refusals, player-only piles and replay after every act.
import { holdingView } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { living, PLAYERS, type Player } from "./living-lighthouse.js";

it("plays a hand of rummy with a named refusal and ordered piles", async () => {
  const meld = ["7C", "7D", "7H"];
  const cards = ["7H", "7D", "3S", "2C", "JS", "5H", "9S", "7S", "4C", "7C"];
  const laid = { is: "player-laid", piece: "7C", pile: "meld" };
  const world = await living((policy) => ({
    ...policy,
    holdings: [
      {
        id: "cards",
        game: "rummy",
        stream: "weather",
        deal: 4,
        outside: "count",
        pieces: cards.map((id) => ({ id, name: id === "7C" ? "Seven of clubs" : id })),
        piles: [
          { id: "meld", face: "up" },
          { id: "discard", face: "up" },
          { id: "reserve", face: "down" },
        ],
      },
    ],
    games: [
      {
        id: "rummy",
        name: "Rummy",
        about: "Meld sevens.",
        players: { min: 2, max: 2 },
        start: { on: "players" },
        actRules: [
          {
            id: "three sevens",
            act: "lay",
            pile: "meld",
            when: {
              is: "any",
              of: [
                { is: "move-is", pieces: meld },
                { is: "all", of: [laid, { is: "move-is", pieces: ["7S"] }] },
              ],
            },
          },
        ],
        score: {
          name: "Points",
          points: [
            {
              id: "sevens",
              worth: 7,
              when: { is: "all", of: [laid, { is: "player-holds-piece", piece: "9S" }] },
            },
          ],
        },
        endings: [
          {
            id: "end",
            name: "End",
            how: "Score and discard your last card.",
            says: "Done.",
            when: {
              is: "all",
              of: [
                { is: "score", atLeast: 7 },
                {
                  is: "not",
                  of: {
                    is: "any",
                    of: cards.map((piece) => ({ is: "player-holds-piece", piece })),
                  },
                },
              ],
            },
            result: "win",
          },
        ],
      },
    ],
  }));
  const act = (who: Player, action: object) => world.act(who, "visitor.commons", { action });
  const play = async (who: Player, action: object) => {
    const result = await act(who, action);
    expect(result.refusal).toBeUndefined();
    return result.events;
  };
  for (const who of ["ada", "bo", "cal"] as const)
    expect((await world.join(who)).refusal).toBeUndefined();
  const gameId = "game-1";
  await play("ada", { kind: "game-start", game: "rummy" });
  await play("ada", { kind: "game-invite", gameId, personaId: PLAYERS.bo });
  await play("bo", { kind: "game-join", gameId });
  const deck = () => world.state().privateHoldings![0]!;
  const view = (who: Player) =>
    holdingView(world.policy.holdings, world.state().privateHoldings, world.body(who)!, []);
  const lay = (pileId: string, ...pieceIds: string[]) => ({
    kind: "lay",
    gameId,
    holdingId: "cards",
    pileId,
    pieceIds,
  });
  const draw = (pileId: string) => ({ kind: "draw-card", gameId, holdingId: "cards", pileId });
  expect(deck().hands.map((hand) => hand.pieces)).toEqual([
    [...meld, "4C"],
    ["7S", "3S", "5H", "2C"],
  ]);
  expect(deck().pile).toEqual(["9S", "JS"]);
  const before = world.state();
  expect((await act("cal", draw("draw"))).code).toBe("not-playing");
  expect((await act("cal", lay("discard", "7C"))).code).toBe("not-playing");
  expect((await act("ada", { kind: "play", pieceId: "7C" })).code).toBe("table-play");
  const bad = await act("ada", lay("meld", "7C", "7H", "4C"));
  expect(bad.refusal).toMatchObject({
    code: "game-rule",
    reason: "That move does not meet the conditions of this game.",
  });
  expect(bad.events).toEqual([]);
  expect(world.state()).toEqual(before);
  const visible = await act("ada", lay("meld", ...meld));
  expect(visible.refusal).toBeUndefined();
  expect(visible.events.find((event) => event.type === "visitor.commons")?.payload).toMatchObject({
    fact: { action: "play", says: "A visitor laid Seven of clubs, 7D, 7H face up." },
  });
  expect(visible.append.perceptions).toBeDefined();
  const score = () => world.state().games!.open[0]!.players[0]!.score;
  expect(score()).toBe(0);
  await play("ada", draw("draw"));
  expect(deck().pile).toEqual(["JS"]);
  expect(score()).toBe(7);
  await play("ada", lay("discard", "4C"));
  await play("bo", lay("discard", "3S"));
  expect((await act("cal", draw("discard"))).code).toBe("not-playing");
  await play("ada", draw("discard"));
  expect(deck().hands[0]!.pieces).toEqual(["9S", "3S"]);
  const hidden = await play("bo", lay("reserve", "2C"));
  expect(
    JSON.stringify(
      hidden.filter((event) => event.type !== "visitor.holding").map((event) => event.payload),
    ),
  ).not.toContain("2C");
  expect(view("ada")?.tables?.[0]?.piles).toEqual([
    { id: "draw", face: "down", count: 1 },
    {
      id: "meld",
      face: "up",
      count: 3,
      pieces: [
        { id: "7C", name: "Seven of clubs" },
        { id: "7D", name: "7D" },
        { id: "7H", name: "7H" },
      ],
    },
    { id: "discard", face: "up", count: 1, pieces: [{ id: "4C", name: "4C" }] },
    { id: "reserve", face: "down", count: 1 },
  ]);
  expect(view("cal")).toBeUndefined();
  await play("ada", draw("reserve"));
  await play("bo", { kind: "pass", personId: PLAYERS.ada, pieceId: "7S" });
  await play("ada", lay("meld", "7S"));
  expect(deck().table?.map((card) => card.piece)).toEqual(["7S", "4C", ...meld]);
  await play("bo", draw("meld"));
  expect(deck().hands[1]!.pieces).toEqual(["5H", "7S"]);
  expect(score()).toBe(7);
  for (const piece of ["2C", "3S", "9S"]) await play("ada", lay("discard", piece));
  expect(world.state().games?.ended[0]).toMatchObject({
    ending: "end",
    players: [{ score: 7, result: "win" }, { score: 0 }],
  });
  expect(world.state().privateHoldings).toBeUndefined();
});
