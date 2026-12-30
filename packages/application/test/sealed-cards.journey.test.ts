// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: A pack can seal a lay and a draw alongside tool uses and settle both cards in order.
import { expect, it } from "vitest";
import { createTimelineClockPolicy } from "../src/index.js";
import { living, type Player } from "./living-lighthouse.js";

it("settles a sealed discard before the other player draws it", async () => {
  const cards = ["7H", "7D", "3S", "2C", "JS", "5H", "9S", "7S", "4C", "7C"];
  const table = (acts: string[]) =>
    living((policy) => ({
      ...policy,
      holdings: [
        {
          id: "cards",
          game: "rummy",
          stream: "weather",
          deal: 4,
          outside: "count",
          pieces: cards.map((id) => ({ id, name: id })),
          piles: [{ id: "discard", face: "up" }],
        },
      ],
      games: [
        {
          id: "rummy",
          name: "Rummy",
          about: "Trade cards.",
          start: { on: "world" },
          players: { min: 2, max: 2 },
          turns: {
            acts,
            pieces: cards,
            leaveOnExit: false,
            phases: [
              {
                id: "trade",
                rule: "sealed",
                from: "everyone",
                orders: { most: 3, kinds: acts },
                conflicts: "none",
                missing: "hold",
                lengthMs: 200000,
                deadlineMs: 259200000,
                remindMs: 172800000,
                advance: false,
              },
            ],
          },
          endings: [
            {
              id: "end",
              name: "End",
              how: "Wait.",
              says: "Done.",
              when: { is: "elapsed", ms: 1000000000 },
              result: "win",
            },
          ],
        },
      ],
    }));
  const world = await table([
    "lay",
    "draw-card",
    "strike",
    "take",
    "wait",
    "smell",
    "taste",
    "play-piece",
    "move",
    "shove",
  ]);
  for (const who of ["ada", "bo"] as const) expect((await world.join(who)).refusal).toBeUndefined();
  const gameId = "game-1";
  const paused = createTimelineClockPolicy(
    {
      epoch: world.now(),
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 100n,
    },
    world.now(),
    0n,
  );
  const clock = { ...paused, running: true };
  const give = async (who: Player, action: object, ...extra: object[]) => {
    const orders = [
      {
        type: "visitor.commons",
        payload: { action: { gameId, holdingId: "cards", pileId: "discard", ...action } },
      },
      ...extra,
    ];
    expect(
      (
        await world.act(
          who,
          "visitor.commons",
          {
            action: { kind: "game-orders", gameId, round: 1, orders },
          },
          clock,
        )
      ).refusal,
    ).toBeUndefined();
  };
  const hands = () => world.state().privateHoldings![0]!.hands.map((hand) => hand.pieces);
  await give(
    "bo",
    { kind: "draw-card" },
    { type: "visitor.move", payload: { exit: "north" } },
    { type: "visitor.shove", payload: { characterId: "beacon.pilot" } },
  );
  expect(hands()).toEqual([
    ["7C", "7D", "7H", "4C"],
    ["7S", "3S", "5H", "2C"],
  ]);
  await give(
    "ada",
    { kind: "lay", pieceIds: ["7C"] },
    {
      type: "visitor.mobility",
      payload: { action: { kind: "pickup", objectId: "beacon.hammer" } },
    },
    {
      type: "visitor.use",
      payload: { use: "strike", toolId: "beacon.hammer", targetId: "beacon.glass" },
    },
  );
  await world.alarm(clock, 1000n);
  expect(world.state().games!.open[0]!.told?.map((t) => t.outcomes)).toEqual([
    [
      { kind: "lay", result: "done" },
      { kind: "take", result: "done" },
      { kind: "strike", result: "refused", why: "This will permanently break Glass." },
    ],
    [
      { kind: "draw-card", result: "done" },
      { kind: "move", result: "done" },
      { kind: "shove", result: "done" },
    ],
  ]);
  expect(hands()).toEqual([
    ["7D", "7H", "4C"],
    ["7S", "3S", "5H", "2C", "7C"],
  ]);
  expect(world.state().games!.open[0]!.turn?.round).toBe(2);

  await expect(table(["play"])).rejects.toThrow(
    "Media play cannot be sealed. Use play-piece for a private piece",
  );
});
