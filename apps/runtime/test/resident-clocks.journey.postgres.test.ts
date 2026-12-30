// test-tier: 1
// test-seconds: 22
// test-claim: Unattended rounds catch up within the clock budget. Guests see local residents and trigger decisions on each clock.
// test-reason: Uses the Worker clock, PostgreSQL deadlines, replay and living guest tools.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { guestWorlds, journalOf, poster } from "./guest-shared-world.js";
import { hall, keeper } from "./living-play.js";

const walk = { kind: "go", exit: "north" };

it("catches up the city courier in bounded steps before a guest returns", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const city = await start("city", true, undefined, {
    time: "own",
    modelsOff: true,
    steadyWeather: true,
    policy: {
      livingOnly: true,
      carrying: true,
      residentRounds: [
        {
          actorId: keeper,
          startSpaceId: hall,
          intervalMs: 10000,
          repeat: true,
          steps: [walk, { kind: "go", exit: "south" }],
        },
      ],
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
