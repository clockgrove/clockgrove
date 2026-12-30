// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: Scoped commands replay phase and seat progress, leaving and open rounds. Only whole play worlds earn time.
import { gamesView } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { createTimelineClockPolicy } from "../src/index.js";
import { living, PLAYERS, type Player } from "./living-lighthouse.js";

const piece = "beacon.hammer";
const pass = { action: { kind: "game-pass", gameId: "game-1" } };
const round = {
  id: "orders",
  rule: "together",
  lengthMs: 100,
  waitFor: "everyone",
  advance: false,
  deadlineMs: 500,
};
async function table(phases: object[], leaveOnExit = false, play = false) {
  const source = await buildVisitorWorldSource();
  if (play) {
    const path = "policies/clock.json";
    const before = decodeResource(source.resources[path]!, path) as object;
    source.resources[path] = encodeResource({ ...before, time: "play" });
    source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
      source.resources[path],
    );
  }
  const world = await living(
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      steppedOutBody: "out",
      actLengths: { pickup: 60, drop: 40 },
      games: [
        {
          id: "table",
          name: "Table",
          about: "Take the hammer.",
          start: { on: "world" },
          space: "beacon.hall",
          players: { min: 1, max: 2 },
          turns: { acts: ["take", "drop"], pieces: [piece], leaveOnExit, phases },
          endings: [
            {
              id: "tower",
              name: "Top",
              how: "Climb.",
              says: "Done.",
              when: { is: "player-in", space: "beacon.tower" },
              result: "win",
            },
          ],
        },
      ],
    })),
    [],
    {},
    undefined,
    undefined,
    false,
    true,
  );
  for (const name of ["ada", "bo", "cal"] as const)
    expect((await world.join(name)).refusal).toBeUndefined();
  const clock = createTimelineClockPolicy(
    {
      epoch: world.now(),
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 100n,
      ...(play && { time: "play" as const }),
    },
    world.now(),
    0n,
  );
  const move = (who: Player, kind: string, objectId = piece) =>
    world.act(who, "visitor.mobility", { action: { kind, objectId } }, clock);
  const view = () =>
    gamesView(world.policy.games, world.state().games, world.body("ada")!, (id) => id).playing[0]!;
  return { world, move, view, clock };
}

it("gates only the table, rotates seats, cycles phases and leaves on exit", async () => {
  const { world, move, view, clock } = await table(
    [
      { id: "trade", rule: "free", end: { act: "drop" } },
      { id: "choose", rule: "ordered", end: { count: 2 } },
      round,
    ],
    true,
  );
  expect((await move("cal", "pickup")).code).toBe("not-playing");
  expect((await move("bo", "pickup")).code).toBeUndefined();
  expect(view().turn?.id).toBe("trade");
  await move("bo", "drop");
  expect(view().turn).toMatchObject({ id: "choose", player: { you: true } });
  expect((await move("bo", "pickup")).refusal).toMatchObject({
    code: "out-of-turn",
    reason: "It is visitor-person-1's turn.",
  });
  expect((await world.act("bo", "visitor.say", { text: piece })).code).toBeUndefined();
  expect((await world.act("bo", "visitor.examine", { target: piece })).code).toBeUndefined();
  expect((await move("bo", "pickup", "beacon.axe-01")).code).toBeUndefined();
  await move("ada", "pickup");
  await move("ada", "pickup");
  expect(view().turn).toMatchObject({ acts: 1, player: { you: true } });
  await move("ada", "drop");
  expect(view().turn).toMatchObject({ player: { id: PLAYERS.bo } });
  await world.act("bo", "visitor.commons", pass);
  expect(view().turn).toMatchObject({ id: "orders", deadline: "1500" });
  await world.act("ada", "visitor.commons", pass);
  expect((await world.act("bo", "visitor.commons", pass, clock)).clock).toBeUndefined();
  expect(view().turn?.id).toBe("trade");
  expect((await world.act("bo", "visitor.move", { exit: "north" })).code).toBeUndefined();
  expect(view().players[1]?.status).toBe("gave-up");
});

it.each(["everyone", "present"])("earns one interval waiting for %s", async (waitFor) => {
  const { world, move, clock, view } = await table(
    [{ ...round, advance: true, waitFor }],
    false,
    true,
  );
  expect((await world.act("bo", "visitor.move", { exit: "north" })).code).toBeUndefined();
  expect(view().players[1]?.status).toBe("playing");
  world.stepOut();
  expect((await move("ada", "pickup")).clock).toBeUndefined();
  expect(view().turn).toMatchObject({ remainingMs: 40, deadline: "1500" });
  expect((await move("ada", "pickup")).code).toBe("turn-too-short");
  const closed = await move("ada", "drop");
  if (waitFor === "everyone") {
    expect(closed.clock).toBeUndefined();
    expect((await move("ada", "pickup")).code).toBe("out-of-turn");
    expect(view().turn).toMatchObject({ done: true, deadline: "1500" });
    world.back();
  }
  const last =
    waitFor === "present" ? closed : await world.act("bo", "visitor.commons", pass, clock);
  expect(last.clock?.simulationAnchor).toBe(world.now() + 100n);
  expect(view().turn).toMatchObject({ done: false, remainingMs: 100 });
});

it("keeps a departed visitor's seat without waiting for them in a present-only round", async () => {
  const { world, clock, view } = await table(
    [{ ...round, advance: true, waitFor: "present" }],
    false,
    true,
  );
  expect((await world.act("bo", "visitor.leave", {}, clock)).code).toBeUndefined();
  expect(view().players[1]?.status).toBe("playing");
  const closed = await world.act("ada", "visitor.commons", pass, clock);
  expect(closed.clock?.simulationAnchor).toBe(world.now() + 100n);
  expect(view().turn).toMatchObject({ done: false, remainingMs: 100 });
});

it("lets players pass at the deadline while the world clock is paused", async () => {
  const { world, view, clock } = await table([round]);
  expect(view().turn?.deadline).toBe("1500");
  const paused = { ...clock, running: false };
  expect((await world.act("ada", "visitor.commons", pass, paused, 1500n)).code).toBeUndefined();
  expect(view().turn).toMatchObject({ done: true, deadline: "1500" });
  expect(
    (await world.act("bo", "visitor.commons", pass, { ...clock, running: true }, 1500n)).refusal,
  ).toMatchObject({
    code: "out-of-turn",
    reason: "The deadline for this round has passed.",
  });
});

it("passes when a character's fallback agreement fails its rule", async () => {
  const world = await living((policy) => ({
    ...policy,
    games: [
      {
        id: "table",
        name: "Table",
        about: "Take the hammer.",
        start: { on: "players" },
        players: { min: 2, max: 2 },
        turns: {
          acts: ["game-agree"],
          pieces: [piece],
          leaveOnExit: false,
          characters: [{ actorId: "beacon.pilot", fallback: "game-agree" }],
          phases: [{ id: "orders", rule: "ordered", end: { count: 1 } }],
        },
        actRules: [
          { id: "hold hammer", act: "game-agree", when: { is: "player-holds", thing: piece } },
        ],
        endings: [
          {
            id: "tower",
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
  const start = await world.act("ada", "visitor.commons", {
    action: { kind: "game-start", game: "table" },
  });
  expect(start.refusal).toBeUndefined();
  expect((await world.act("ada", "visitor.commons", pass)).refusal).toBeUndefined();
  const open = world.state().games!.open[0]!;
  expect(open.players[1]).toMatchObject({ personaId: "beacon.pilot", agrees: false });
  expect(open.turn?.seats).toEqual([]);
});
