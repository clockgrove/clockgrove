// test-tier: 1
// test-seconds: 20
// test-claim: Two witnessed drops start inspections and local witnesses learn why the resident checks, passes and trades.
// test-reason: Guest commands, scheduled rounds and each player's scene history cross the runtime and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds, pair } from "./guest-shared-world.js";
import { decodeStored, storedState } from "./stored-state.js";
import { truthOf } from "./world-fixture.js";

it("learns from repeated drops and shows the reasons for a round only to witnesses", async ({
  onTestFinished,
}) => {
  const hammer = pair.toolId;
  const axe = "beacon.axe-01";
  const { call, fixture } = await (await guestWorlds(onTestFinished))("habits", true, undefined, {
    modelsOff: true,
    time: "play",
    steadyWeather: true,
    decisionAndTideIntervalMs: 600000n,
    // Leave the keeper free for rounds instead of seeking food.
    behavior: {
      hungerWeight: 0,
      utility: {
        schemaVersion: 1,
        scorer: "clockgrove.routine-utility",
        scorerVersion: 1,
        biteQuantity: 1,
        expectationWeight: 0,
        hungerReliefPerUnit: 1000,
        perceptionRange: 5000n,
        thirstReliefPerUnit: 1000,
        thirstWeight: 0,
        travelWeight: 2000,
        unitsPerSecond: 1000n,
      },
    },
    policy: {
      livingOnly: true,
      carrying: true,
      playerNeeds: {},
      actLengths: { pickup: 0, drop: 0, move: 0 },
      residentRounds: [
        {
          actorId: "beacon.master",
          startSpaceId: "beacon.hall",
          intervalMs: 10000,
          repeat: true,
          learnFromDrops: true,
          steps: [
            { kind: "inspect" },
            { kind: "swap", objectId: axe, leaveId: hammer },
            { kind: "take", objectId: hammer },
            { kind: "swap", objectId: axe, leaveId: hammer },
            { kind: "go", exit: "north" },
            { kind: "go", exit: "south" },
          ],
        },
      ],
    },
  });
  const ask = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
    expect(result.error, JSON.stringify(result.value.error ?? result.value.reason)).toBe(false);
    return result.value;
  };
  const { token } = await ask("play_join", { name: "Ada" });
  const ben = await ask("play_join", { name: "Ben", allowSkip: true });
  const play = async (action: object, who = token) => {
    const result = await ask("play_act", { token: who, action });
    expect(result.outcome?.status, JSON.stringify([action, result.outcome?.code])).toBe(
      "committed",
    );
    return result.items.map((item: { text: string }) => item.text).join(" ");
  };
  const leave = async () => {
    await play({ kind: "carry", act: "pickup", thingId: hammer });
    await play({ kind: "carry", act: "drop", thingId: hammer });
  };
  const rest = { kind: "rest", minutes: 1 };
  const sql = truthOf(fixture as never);
  const steps = () =>
    sql("SELECT count(*) FROM clockgrove.events WHERE event_type='resident.stepped'");
  await play({ kind: "go", exit: "north" }, ben.token);
  await leave();
  await play(rest);
  expect(await steps()).toBe("0");
  await leave();
  expect(await sql("SELECT next_process_due_at FROM clockgrove.partition_states")).toBe("170000");
  const seen = await play(rest);
  const { state } = decodeStored(
    JSON.parse(await sql(`SELECT ${storedState()} FROM clockgrove.partition_states`)),
  );
  const keeper = state.entities.find((actor) => actor.objectId === "beacon.master");
  expect({
    site: keeper?.dropSite,
    room: keeper?.spaceId,
    time: state.simulationTime,
    steps: await steps(),
    completed: state.residentRounds?.[0]?.completedLap,
  }).toEqual({
    site: { spaceId: "beacon.hall", learnedAt: "160000" },
    room: "beacon.hall",
    time: 220000n,
    steps: "6",
    completed: true,
  });
  expect(seen).toContain("checks for loose things, pointing out where visitors keep leaving them.");
  expect(seen).toContain("passes something by, unable to leave the intended trade in return.");
  expect(seen).toContain("shows they took one thing because they could leave another in exchange.");
  expect(
    await sql(
      "SELECT string_agg(event_type || ' ' || clockgrove.order_told_field(payload,'objectId'), ',' ORDER BY partition_sequence) FROM clockgrove.events WHERE event_type IN ('resident.took','resident.dropped')",
    ),
  ).toBe("resident.took beacon.hammer,resident.dropped beacon.hammer,resident.took beacon.axe-01");
  const remote = await ask("play_look", { token: ben.token });
  expect(JSON.stringify(remote.items)).not.toMatch(/checks for loose|passes something|in exchange/);
  expect(await play(rest)).toContain("where visitors keep leaving them");
});
