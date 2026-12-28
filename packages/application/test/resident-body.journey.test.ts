// test-tier: 0
// test-seconds: 1
// test-claim: A game character learns, works, eats and crosses with its own hands and needs. Each turn replays.
import { expect, it } from "vitest";
import { living } from "./living-lighthouse.js";

const actorId = "beacon.master";
const food = "beacon.hammer";
const book = "beacon.chest";
const pass = { action: { kind: "game-pass", gameId: "game-1" } };
it("plays with the keeper's own knowledge, fatigue, hunger and cargo", async () => {
  const world = await living((policy) => ({
    ...policy,
    playerNeeds: {},
    tiredness: { limit: 1, restMs: 60000 },
    spaces: policy.spaces.map(({ denyEntry: _, ...space }) => space),
    knowHow: [{ id: "knots", name: "Knots", opens: [{ use: "strike", targetId: "beacon.desk" }], readIn: [book] }],
    games: [
      {
        id: "table",
        name: "Table",
        about: "Carry a meal.",
        start: { on: "players" },
        players: { min: 2, max: 2 },
        turns: {
          acts: ["read", "take", "care", "move"],
          pieces: [food, book],
          leaveOnExit: false,
          characters: [
            {
              actorId,
              fallback: ["read", "take", "care", "move"],
              moves: [
                { type: "visitor.commons", payload: { action: { kind: "read", objectId: book } } },
                {
                  type: "visitor.mobility",
                  payload: { action: { kind: "pickup", objectId: food } },
                },
                { type: "visitor.care", payload: { action: { kind: "eat", objectId: food } } },
                { type: "visitor.move", payload: { exit: "north" } },
              ],
            },
          ],
          phases: [{ id: "turn", rule: "ordered", end: { count: 1 } }],
        },
        endings: [
          {
            id: "top",
            name: "Top",
            how: "Climb.",
            says: "Done.",
            when: { is: "player-in", space: "beacon.tower" },
            result: "win",
          },
        ],
      },
    ],
  }));
  await world.join("ada");
  world.set((state) => ({
    ...state,
    entities: state.entities.map((e) =>
      e.objectId === food
        ? { ...e, resource: { kind: "food", quantity: 2 } }
        : e.objectId === actorId
          ? {
              ...e,
              needs: {
                hunger: 1,
                wetness: 0,
                hungerRemainder: 0n,
                wetnessRemainder: 0n,
                integratedAt: state.simulationTime,
              },
            }
          : e,
    ),
  }));
  expect(
    (await world.act("ada", "visitor.commons", { action: { kind: "game-start", game: "table" } }))
      .refusal,
  ).toBeUndefined();
  const play = async () =>
    expect((await world.act("ada", "visitor.commons", pass)).refusal).toBeUndefined();
  await play();
  expect(world.thing(actorId)?.knowHow).toEqual(["knots"]);
  await play();
  expect(world.thing(actorId)?.tiredUntil).toBe(world.now() + 60000n);
  expect(world.thing(food)?.heldBy).toEqual({ kind: "character", objectId: actorId });
  await play();
  expect(world.thing(actorId)?.needs?.hunger).toBe(0);
  expect(world.thing(food)?.resource?.quantity).toBe(1);
  await play();
  expect(world.thing(actorId)?.spaceId).toBe("beacon.gallery");
  expect(world.thing(food)?.spaceId).toBe("beacon.gallery");
  expect(world.state().visitors).toHaveLength(1);
  expect(world.body("ada")?.spaceId).toBe("beacon.hall");
  expect(world.body("ada")?.knowHow).toBeUndefined();
  expect(world.body("ada")?.tiredUntil).toBeUndefined();
});
