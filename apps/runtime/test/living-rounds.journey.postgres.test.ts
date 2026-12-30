// test-tier: 1
// test-seconds: 51
// test-claim: Resident rounds cross places, wait quietly and catch up within the clock budget. Guests see local residents and trigger decisions on each clock.
// test-reason: Requires the live guest tools, PostgreSQL place dispatch and replay.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { guestWorlds, journalOf, poster } from "./guest-shared-world.js";
import { gallery, hall, journey, keeper } from "./living-play.js";

const walk = { kind: "go", exit: "north" };
const round = { actorId: keeper, startSpaceId: hall, intervalMs: 10000, steps: [walk] };
const policy = { livingOnly: true, carrying: true, actLengths: { move: 10000 } };

it("continues a round across places with models off and quiet blocked retries", async (ctx) => {
  const tower = "beacon.tower";
  const { ada, act, run, events, replays } = await journey(ctx, {
    policy: {
      ...policy,
      residentRounds: [
        { ...round, steps: [{ kind: "go", exit: "east" }] },
        {
          ...round,
          actorId: "beacon.pilot",
          startSpaceId: gallery,
          steps: [
            { kind: "go", exit: "up" },
            { kind: "go", exit: "down" },
          ],
        },
      ],
    },
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: [gallery, hall, "beacon.store"] },
        { placeId: "beacon.above", spaces: [tower] },
      ],
    },
  });
  const records = async (type: string) =>
    (await events())
      .filter((e) => e.type === type)
      .map(
        (e) =>
          decodeCanonicalNode(e.payload.kernelEvent) as {
            simulationTime: bigint;
            payload: { objectId?: string; spaceId?: string; actorId?: string };
          },
      );
  const arrivals = async () =>
    (await records("place.arrived"))
      .filter((e) => e.payload.objectId === "beacon.pilot")
      .map((e) => e.payload.spaceId);
  await act(walk);
  await expect.poll(arrivals).toEqual([tower]);
  // Play time belongs to each place. Follow the pilot to advance the tower clock.
  const crossing = await run("play_act", { token: ada.token, action: { kind: "go", exit: "up" } });
  expect(crossing.outcome).toMatchObject({ status: "committed", crossing: { spaceId: tower } });
  await act({ kind: "go", exit: "down" }, undefined, crossing.token);
  await expect.poll(arrivals).toEqual([tower, gallery]);
  expect(
    (await records("resident.stepped"))
      .filter((e) => e.payload.actorId === keeper)
      .map((e) => e.simulationTime),
  ).toEqual([100000n]);
  await replays(gallery);
  await replays(tower);
});

it("allows talk after walking to a resident away from the membership room", async (ctx) => {
  const start = await guestWorlds(ctx.onTestFinished);
  const { call } = await start("talk", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    policy: {
      ...policy,
      residentRounds: [{ ...round, steps: [walk, { kind: "go", exit: "south" }] }],
    },
  });
  for (const guest of [await call("play_join", { name: "Ada" }), await call("play_start")]) {
    expect(guest.error, guest.text).toBe(false);
    const act = async (action: object) => {
      const result = await call("play_act", { token: guest.value.token, action });
      expect(result.value.outcome, JSON.stringify(action)).toMatchObject({ status: "committed" });
      return result.value;
    };
    expect((await act(walk)).look.place.id).toBe(gallery);
    expect((await act({ kind: "go", exit: "south" })).look.place.id).toBe(hall);
    const reply = await act({ kind: "talk", personId: keeper, text: "What do you need?" });
    expect(reply.outcome.reply).toMatchObject({
      speaker: { id: keeper },
      text: expect.stringMatching(/\S/),
    });
  }
});

it("catches up the city courier in bounded steps before a guest returns", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const city = await start("city", true, undefined, {
    time: "own",
    modelsOff: true,
    steadyWeather: true,
    policy: {
      ...policy,
      residentRounds: [{ ...round, repeat: true, steps: [walk, { kind: "go", exit: "south" }] }],
    },
  });
  const { world, call } = city;
  const { read, events, replays } = journalOf(city);
  const due = await read(
    "SELECT next_process_due_at::text AS due FROM clockgrove.partition_states",
  );
  expect(due).toEqual([{ due: "100000" }]);
  // The local clock runs at most 32 commands in a request. No guest drives the walk.
  const advance = async () => {
    const response = await poster(world.origin)(
      "/v1/runtime/clock/advance",
      { ...world.scope, throughMs: 420000 },
      world.owner.credential,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      complete: boolean;
      simulationTime: string;
      commands: number;
    };
  };
  let reached = await advance();
  expect(reached.complete).toBe(false);
  expect(reached.commands).toBeLessThanOrEqual(32);
  while (!reached.complete) {
    const previous = Number(reached.simulationTime);
    expect(previous).toBeLessThan(420000);
    reached = await advance();
    expect(Number(reached.simulationTime)).toBeGreaterThan(previous);
  }
  expect(reached.simulationTime).toBe("420000");
  const steps = (await events()).filter((e) => e.type === "resident.stepped");
  expect(
    steps.map(
      (e) =>
        (decodeCanonicalNode(e.payload.kernelEvent) as { simulationTime: bigint }).simulationTime,
    ),
  ).toEqual(Array.from({ length: 33 }, (_, i) => 100000n + 10000n * BigInt(i)));
  const guest = await call("play_join", { name: "Ada" });
  expect(guest.error, guest.text).toBe(false);
  expect(guest.value.look.residents ?? []).not.toContainEqual(
    expect.objectContaining({ id: keeper }),
  );
  const north = await call("play_act", { token: guest.value.token, action: walk });
  expect(north.value.look.residents).toContainEqual(expect.objectContaining({ id: keeper }));
  await replays();
});

for (const [time, pack, label, line] of [
  ["play", "mystery-house", "Ask for the key", "Behind the door."],
  ["own", "city", "Ask about deliveries", "The courier left at dawn."],
  ["either", "trading-post", "Ask the price", "Two coins."],
] as const)
  it("answers an entrance and an act on " + time + " time", async ({ onTestFinished }) => {
    const start = await guestWorlds(onTestFinished);

    const point = {
      actorId: keeper,
      spaceId: hall,
      choices: [
        { id: "answer", label: "Answer", effect: { kind: "say", line } },
        { id: "wait", label: "Wait", effect: { kind: "quiet" } },
      ],
      fallback: "answer",
    };
    const place = await start(pack, true, undefined, {
      time,
      modelsOff: true,
      steadyWeather: true,
      policy: {
        livingOnly: true,
        residentDecisions: [
          { ...point, id: "welcome", when: { kind: "enter" } },
          { ...point, id: "ask", when: { kind: "act", label } },
        ],
      },
    });
    const guest = await place.call("play_join", { name: "Ada" });
    expect(guest.error, guest.text).toBe(false);
    const decisions = async () =>
      (await journalOf(place).events())
        .filter((e) => e.type === "visitor.decision")
        .map((e) => e.payload.point);
    expect(await decisions()).toEqual(["welcome"]);
    const asked = await place.call("play_act", {
      token: guest.value.token,
      action: { kind: "encounter", label },
    });
    expect(asked.value.outcome).toMatchObject({ status: "committed" });
    expect(await decisions()).toEqual(["welcome", "ask"]);
  });
