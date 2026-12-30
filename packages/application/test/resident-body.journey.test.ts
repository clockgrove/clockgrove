// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: A game character tastes, learns, works, eats and crosses with its own hands and needs. Each turn replays.
import { actingHolder, characterSeat, emptyVisitorSenses, examineThing } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { createTimelineClockPolicy } from "../src/index.js";
import { residentRules } from "../src/world-command/acting.js";
import { residentBody } from "../src/world-command/resident-play.js";
import { living } from "./living-lighthouse.js";

const actorId = "beacon.master";
const food = "beacon.hammer";
const book = "beacon.chest";
const pass = { action: { kind: "game-pass", gameId: "game-1" } };
it("plays with the keeper's own knowledge, fatigue, hunger and cargo", async () => {
  const world = await living(
    (policy) => ({
      ...policy,
      playerNeeds: {},
      tiredness: { limit: 1, restMs: 60000 },
      spaces: policy.spaces.map(({ denyEntry: _, ...space }) => space),
      knowHow: [
        {
          id: "knots",
          name: "Knots",
          opens: [{ use: "strike", targetId: "beacon.desk" }],
          readIn: [book],
        },
      ],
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
                  {
                    type: "visitor.commons",
                    payload: { action: { kind: "read", objectId: book } },
                  },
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
          actRules: [{ id: "carry food", act: "care", when: { is: "player-holds", thing: food } }],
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
    }),
    [{ subject: "visitor", fact: "senses", value: ["touch", "hearing"] }],
  );
  await world.join("ada");
  world.set((state) => ({
    ...state,
    entities: state.entities.map((e) =>
      e.objectId === food
        ? { ...e, resource: { kind: "food", quantity: 2 } }
        : e.objectId === actorId
          ? {
              ...e,
              actor: {
                integratedAt: state.simulationTime,
                meters: [
                  {
                    name: "appetite",
                    value: 1,
                    perInterval: 0,
                    remainder: 0n,
                    relief: "food" as const,
                    reliefPerUnit: 1,
                  },
                ],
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
  expect(world.thing(actorId)?.actor?.meters.find((m) => m.name === "appetite")?.value).toBe(0);
  expect(world.thing(food)?.resource?.quantity).toBe(1);
  await play();
  expect(world.thing(actorId)?.spaceId).toBe("beacon.gallery");
  expect(world.thing(food)?.spaceId).toBe("beacon.gallery");
  expect(world.state().visitors).toHaveLength(1);
  expect(world.body("ada")?.spaceId).toBe("beacon.hall");
  expect(world.body("ada")?.knowHow).toBeUndefined();
  expect(world.body("ada")?.tiredUntil).toBeUndefined();
});

it("settles a sealed pickup and crossing on the same character", async () => {
  const orders = [
    { type: "visitor.mobility", payload: { action: { kind: "pickup", objectId: food } } },
    { type: "visitor.move", payload: { exit: "north" } },
  ];
  const world = await living((policy) => ({
    ...policy,
    spaces: policy.spaces.map(({ denyEntry: _, ...space }) => space),
    games: [
      {
        id: "orders",
        name: "Orders",
        about: "Go north.",
        start: { on: "world" },
        players: { min: 1, max: 2 },
        turns: {
          pieces: [food],
          acts: ["take", "move"],
          leaveOnExit: false,
          characters: [
            {
              actorId,
              fallback: "game-orders",
              moves: [
                { type: "visitor.commons", payload: { action: { kind: "game-orders", orders } } },
              ],
            },
          ],
          phases: [
            {
              id: "travel",
              rule: "sealed",
              from: "everyone",
              orders: { most: 2, kinds: ["take", "move"] },
              conflicts: "none",
              missing: "hold",
              lengthMs: 200000,
              deadlineMs: 259200000,
              advance: false,
            },
          ],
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
  const clock = {
    ...createTimelineClockPolicy(
      {
        epoch: world.now(),
        wallEpoch: "1970-01-01T00:00:00.000Z",
        simulationMillisecondsPerWallMillisecond: 1,
        decisionIntervalMs: 100n,
      },
      world.now(),
      0n,
    ),
    running: true,
  };
  const result = await world.act(
    "ada",
    "visitor.commons",
    { action: { kind: "game-orders", gameId: "game-1", round: 1, orders: [] } },
    clock,
    1000n,
  );
  expect(result.refusal).toBeUndefined();
  expect(world.state().games?.open[0]?.turn?.closed).toBe("everyone");
  await world.alarm(clock, 1000n);
  expect(world.thing(food)).toMatchObject({
    spaceId: "beacon.gallery",
    heldBy: { kind: "character", objectId: actorId },
  });
  expect(world.thing(actorId)?.spaceId).toBe("beacon.gallery");
  expect(world.body("ada")?.spaceId).toBe("beacon.hall");
});

it("offers and reports taste by the keeper's senses independently of the visitor", async () => {
  const world = await living((policy) => policy);
  const state = world.state();
  const body = residentBody(state, characterSeat(actorId))!;
  const keeper = { ...body, person: actingHolder(body), senses: emptyVisitorSenses };
  const current = { state, possessions: [] };
  for (const [resident, visitor, allowed] of [
    [undefined, undefined, true],
    [["sight", "taste"], ["sight"], true],
    [["sight"], ["sight", "taste"], false],
  ] as const) {
    const facts = [
      { subject: food, fact: "material", value: "iron" },
      { subject: "beacon.keeper-kind", fact: "senses", value: resident },
      { subject: "visitor", fact: "senses", value: visitor },
    ];
    const rules = residentRules(
      { policy: world.policy, facts, contentHash: "fixture" },
      world.thing(actorId)!,
    );
    const policy = { ...rules.policy, facts };
    const menu = examineThing(policy, current, keeper, food);
    expect(menu.ok && menu.choices.includes("taste")).toBe(allowed);
    const result = examineThing(policy, current, keeper, food, "taste");
    expect(
      result.ok &&
        result.examined.facts.some(
          ({ fact, senses }) => fact === "material" && senses.includes("taste"),
        ),
    ).toBe(allowed);
  }
});
