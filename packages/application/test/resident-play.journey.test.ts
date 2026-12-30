// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: A resident reads the elected course, chooses a legal card from its own view and gives sealed orders, replaying both.
import { expect, it } from "vitest";
import { createTimelineClockPolicy } from "../src/index.js";
import { living, PLAYERS } from "./living-lighthouse.js";

const actorId = "beacon.master";
const gameId = "game-1";
const base = {
  id: "contest",
  name: "Contest",
  about: "Play.",
  players: { min: 2, max: 2 },
  start: { on: "players" },
  endings: [
    {
      id: "late",
      name: "Late",
      how: "Wait.",
      says: "Over.",
      when: { is: "elapsed", ms: 900000 },
      result: "neither",
    },
  ],
};
const start = { action: { kind: "game-start", game: "contest" } };
it("shows the elected course, offers only legal lays from the resident's hand in a together turn and replays the selected lay", async () => {
  const prompts: string[] = [];
  const cards = ["ruby", "jade", "pearl", "amber", "opal", "onyx"];
  const world = await living(
    (policy) => ({
      ...policy,
      commons: {
        quorum: 2,
        settings: [
          {
            kind: "choice",
            id: "course",
            name: "Ship’s course",
            initial: "sol",
            options: [
              { id: "sol", label: "Sol" },
              { id: "luna", label: "Lunar orbit" },
            ],
          },
        ],
      },
      holdings: [
        {
          id: "deck",
          stream: "weather",
          deal: 2,
          outside: "count",
          game: "contest",
          pieces: cards.map((id) => ({ id, name: id })),
          piles: [
            { id: "board", face: "up" },
            { id: "blocked", face: "down" },
          ],
        },
      ],
      games: [
        {
          ...base,
          score: {
            name: "Navigation",
            points: [
              {
                id: "orbit",
                worth: 2,
                when: { is: "all", of: [{ is: "setting", settingId: "course", optionId: "luna" }] },
              },
            ],
          },
          actRules: [
            { id: "locked", act: "lay", pile: "blocked", when: { is: "elapsed", ms: 500000 } },
          ],
          turns: {
            acts: ["draw-card", "lay"],
            pieces: cards,
            leaveOnExit: false,
            characters: [{ actorId, model: { alias: "choose", maxCostMicrousd: 1 } }],
            phases: [
              {
                id: "all",
                rule: "together",
                waitFor: "everyone",
                lengthMs: 600000,
                end: { count: 3 },
                advance: false,
              },
            ],
          },
        },
      ],
    }),
    [],
    { [PLAYERS.ada]: ["world-member"], [PLAYERS.bo]: ["world-member"] },
    undefined,
    undefined,
    false,
    false,
    () => ({
      async pick(input) {
        prompts.push(JSON.stringify(input));
        const label =
          prompts.length <= 2
            ? Object.keys(input.options).find((key) => input.options[key] === "Draw from draw")!
            : Object.keys(input.options).filter((key) =>
                input.options[key]?.startsWith("Lay "),
              )[1]!;
        return {
          status: "completed",
          label,
          model: "choose",
          confidence: null,
          costMicrousd: 0,
          latencyMs: 0,
        };
      },
    }),
  );
  await world.join("ada");
  await world.join("bo");
  await world.act("ada", "visitor.commons", {
    action: { kind: "propose", settingId: "course", optionId: "luna" },
  });
  expect(world.state().commons?.settings).toEqual([{ settingId: "course", optionId: "sol" }]);
  const vote = { action: { kind: "vote", proposalId: "proposal-1", choice: "yes" } };
  await world.act("ada", "visitor.commons", vote);
  expect(world.state().commons?.proposals[0]?.yes).toEqual([PLAYERS.ada]);
  await world.act("bo", "visitor.commons", vote);
  expect(world.state().commons?.settings).toEqual([{ settingId: "course", optionId: "luna" }]);
  await world.act("ada", "visitor.commons", start);
  const deck = world.state().privateHoldings![0]!;
  const [other, mine] = deck.hands;
  expect(mine?.personaId).toBe(actorId);
  await world.act("ada", "visitor.commons", { action: { kind: "game-pass", gameId } });
  expect(world.state().games!.open[0]!.players.map((p) => p.score)).toEqual([2, 2]);
  expect(prompts).toHaveLength(3);
  expect(JSON.parse(JSON.parse(prompts[0]!).state).memory[0]).toEqual({
    setting: "Ship’s course",
    option: "Lunar orbit",
  });
  expect(new Set(prompts.map((prompt) => JSON.parse(prompt).callId)).size).toBe(3);
  expect(world.state().privateHoldings![0]!.pile).toEqual([]);
  for (const piece of deck.pile) {
    expect(prompts[0]).not.toContain(piece);
    expect(prompts[2]).toContain(piece);
  }
  for (const piece of other!.pieces) expect(prompts.join()).not.toContain(piece);
  for (const piece of mine!.pieces) expect(prompts[0]).toContain(piece);
  expect(prompts.join()).not.toContain("on blocked");
  expect(world.state().privateHoldings![0]!.table).toMatchObject([
    { piece: mine!.pieces[1], pile: "board" },
  ]);
});
it("settles the resident leader's sealed order through the player handler", async () => {
  const world = await living((policy) => ({
    ...policy,
    games: [
      {
        ...base,
        sides: ["one", "two"].map((id) => ({
          id,
          name: id,
          capacity: 1,
          holds: {},
          onAbandon: { kind: "hold" },
        })),
        turns: {
          acts: ["take"],
          pieces: ["beacon.hammer"],
          leaveOnExit: false,
          characters: [{ actorId }],
          phases: [
            {
              id: "secret",
              rule: "sealed",
              from: "leader",
              conflicts: "none",
              missing: "hold",
              orders: { most: 1, kinds: ["take"] },
              lengthMs: 600000,
              advance: false,
            },
          ],
        },
      },
    ],
  }));
  await world.join("ada");
  await world.act("ada", "visitor.commons", start);
  const open = world.state().games!.open[0]!;
  expect(open.players[1]).toMatchObject({ personaId: actorId, sideId: "two" });
  expect(open.sealed).toMatchObject([
    { personaId: actorId, orders: [{ type: "visitor.mobility" }] },
  ]);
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
  await world.act(
    "ada",
    "visitor.commons",
    { action: { kind: "game-orders", gameId, round: 1, orders: [] } },
    clock,
    1n,
  );
  await world.alarm(clock, 2n);
  expect(world.thing("beacon.hammer")?.heldBy).toEqual({ kind: "character", objectId: actorId });
});

it("keeps resident points off the passing player's receipt", async () => {
  const world = await living((policy) => ({
    ...policy,
    games: [
      {
        ...base,
        score: {
          name: "Points",
          points: [
            { id: "hammer", worth: 3, when: { is: "player-holds", thing: "beacon.hammer" } },
          ],
        },
        turns: {
          acts: ["take"],
          pieces: ["beacon.hammer"],
          leaveOnExit: false,
          characters: [{ actorId }],
          phases: [{ id: "take", rule: "ordered", end: { count: 1 } }],
        },
      },
    ],
  }));
  await world.join("ada");
  await world.act("ada", "visitor.commons", start);
  const receipt = await world.act("ada", "visitor.commons", {
    action: { kind: "game-pass", gameId },
  });
  expect(world.state().games!.open[0]!.players.map((p) => p.score)).toEqual([0, 3]);
  expect(receipt.append.stableResult).not.toHaveProperty("scoreChanges");
});
