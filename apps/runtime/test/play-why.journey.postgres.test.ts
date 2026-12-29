// test-tier: 1
// test-seconds: 47.1
// test-claim: Guest why distinguishes resident acts, protects cues and identifies the player's causes.
// test-reason: Uses the guest MCP server, recorded events and PostgreSQL scene replay.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { hall, keeper } from "./living-play.js";

it("explains only the acts and reasons this player could notice", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const world = await start("why", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    bell: true,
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
      residentRounds: [
        {
          actorId: keeper,
          startSpaceId: hall,
          // The fixture starts at 100 s. The round falls inside the minute of rest.
          intervalMs: 140000,
          steps: [{ kind: "go", exit: "north" }],
        },
      ],
      residentDecisions: ["trust", "doubt"].map((cue, i) => ({
        id: "response" + i,
        actorId: keeper,
        spaceId: hall,
        when: { kind: "act", label: i ? "Ask again" : "Ask the keeper" },
        choices: [
          { id: "answer", label: "Private reason", cue, effect: { kind: "say", line: "Listen." } },
          { id: "quiet", label: "Secret place", effect: { kind: "quiet" } },
        ],
        fallback: "answer",
      })),
    },
  });
  const { call } = world;
  const run = async (name: string, args: object = {}) => {
    const result = await call(name, { ...args });
    expect(result.error, result.value.reason).toBe(false);
    return result.value;
  };
  const { token } = await run("play_join", { name: "Ada" });
  const other = (await run("play_join", { name: "Bob", allowSkip: true })).token;
  const act = async (action: object) => {
    const result = await run("play_act", { token, action });
    expect(result.outcome, JSON.stringify(action)).toMatchObject({ status: "committed" });
    return result.items;
  };
  for (const [args, reason] of [
    [{ day: 1 }, "Pass day with eventIds alone."],
    [{ thing: keeper, day: 1 }, "Pass day with eventIds alone."],
    [{ eventIds: ["x"], before: "x" }, "Pass before with thing alone."],
    [{ before: "x" }, "Pass before with thing alone."],
    [{ thing: keeper, eventIds: ["x"] }, "Pass eventIds or thing, not both."],
    [{ gameId: "x", thing: keeper }, "Pass gameId alone."],
    [{ damage: true, gameId: "x" }, "Pass damage alone."],
  ] as const) {
    const result = await call("play_why", { token, ...args });
    expect(result.error).toBe(true);
    expect(result.value).toMatchObject({ error: "invalid_tool_input", reason });
  }
  const { read } = journalOf(world);
  const last = async (type: string) =>
    (
      await read(
        "SELECT event_id FROM clockgrove.events WHERE event_type=$1 ORDER BY journal_position DESC LIMIT 1",
        [type],
      )
    )[0]!.event_id;
  const open = async (token: string, id: string) =>
    (await run("play_why", { token, eventIds: [id] })).events;
  for (const [i, reason] of [
    "They trust you.",
    "They are not ready to confide in you.",
  ].entries()) {
    await act({ kind: "encounter", label: i ? "Ask again" : "Ask the keeper" });
    await run("play_look", { token: other });
    const id = await last("character.called");
    const mine = await open(token, id);
    expect(mine).toMatchObject([
      {
        text: expect.stringContaining("Listen."),
        why: {
          private: true,
          explanation: "It was their choice. " + reason,
          causes: [
            { eventId: await last("VisitorSpeech"), you: true, text: "You made this gesture." },
          ],
        },
      },
    ]);
    const theirs = await open(other, id);
    expect(theirs).toMatchObject([{ why: { explanation: "It was their choice." } }]);
    expect(JSON.stringify(theirs)).not.toMatch(
      /trust|confide|"you":true|Private reason|Secret place/,
    );
    expect(JSON.stringify(mine)).not.toMatch(/Private reason|Secret place|No model requested/);
  }
  expect(await open(token, await last("visitor.decision"))).toEqual([]);
  const items = await act({ kind: "rest", minutes: 1 });
  const departure = await open(token, await last("character.left"));
  expect(departure).toMatchObject([{ why: { explanation: "They were making their rounds." } }]);
  expect(JSON.stringify(departure)).not.toMatch(/gallery|pilot/i);
  expect(items).toContainEqual(
    expect.objectContaining({ text: "Keeper leaves.", eventIds: [departure[0].eventId] }),
  );
  expect(await run("play_recap", { token, at: departure[0].eventId })).toMatchObject({
    historical: true,
  });
  expect(await open(token, departure[0].eventId)).toEqual(departure);
  expect(await open(token, await last("character.arrived"))).toEqual([]);
});
