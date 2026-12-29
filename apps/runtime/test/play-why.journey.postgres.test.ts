// test-tier: 1
// test-seconds: 15
// test-claim: Guest why distinguishes resident acts, protects cues and identifies the player's causes.
// test-reason: Uses the guest MCP server, recorded events and PostgreSQL scene replay.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { gallery, hall, keeper } from "./living-play.js";

it("explains only the acts and reasons this player could notice", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const world = await start("why", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    bell: true,
    decisionAndTideIntervalMs: 600000n,
    policy: {
      livingOnly: true,
      carrying: true,
      residentRounds: [
        {
          actorId: keeper,
          startSpaceId: hall,
          intervalMs: 50000,
          steps: [{ kind: "go", exit: "north" }],
        },
      ],
      residentDecisions: ["trust", "doubt"].map((cue, i) => ({
        id: "response" + i,
        actorId: i ? "beacon.pilot" : keeper,
        spaceId: i ? gallery : hall,
        when: { kind: "enter" },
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
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const other = (await run("play_join", { name: "Bob", allowSkip: true })).token;
  const { token } = await run("play_join", { name: "Ada" });
  const act = async (action: object, who = token) => {
    const result = await run("play_act", { token: who, action });
    expect(
      result.outcome,
      JSON.stringify([
        action,
        result.look.place.id,
        result.outcome.code,
        result.outcome.reason,
        result.may.act.filter((a: { kind: string }) => a.kind === "encounter"),
      ]),
    ).toMatchObject({ status: "committed" });
  };
  for (const args of [
    { day: 1 },
    { thing: keeper, day: 1 },
    { eventIds: ["x"], before: "x" },
    { before: "x" },
  ]) {
    const result = await call("play_why", { token, ...args });
    expect(result.value).toMatchObject({
      error: "invalid_tool_input",
      reason: "day" in args ? "Pass day with eventIds alone." : "Pass before with thing alone.",
    });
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
    if (i) {
      await act({ kind: "go", exit: "north" }, other);
      await act({ kind: "go", exit: "north" });
    }
    await run("play_look", { token: other });
    expect(
      await read(
        "SELECT event_type, payload->'arrivals' as arrivals, payload->'heardArrivals' as heard, payload->'spaceId' as room FROM clockgrove.events ORDER BY journal_position",
      ),
    ).toContainEqual(expect.objectContaining({ event_type: "character.called" }));
    const id = await last("character.called");
    const mine = await open(token, id);
    expect(mine).toMatchObject([
      {
        text: expect.stringContaining("Listen."),
        why: {
          private: true,
          explanation: "It was their choice. " + reason,
          causes: [
            {
              eventId: await last("VisitorTransition"),
              you: true,
              text: "You changed where you were.",
            },
          ],
        },
      },
    ]);
    const theirs = await open(other, id);
    expect(theirs).toMatchObject([{ why: { explanation: "It was their choice." } }]);
    expect(JSON.stringify(theirs)).not.toMatch(
      /trust|confide|"you":true|Private reason|Secret place/,
    );
    expect(await open(token, await last("visitor.decision"))).toEqual([]);
  }
  await act({ kind: "go", exit: "south" });
  await act({ kind: "rest", minutes: 1 });
  expect(await open(token, await last("character.left"))).toMatchObject([
    { why: { explanation: "They were making their rounds." } },
  ]);
  expect(await open(token, await last("character.arrived"))).toEqual([]);
});
