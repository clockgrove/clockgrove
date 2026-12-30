// test-tier: 1
// test-seconds: 47.1
// test-claim: Guest why distinguishes resident acts, tells who asked for one only to those who heard, protects cues and identifies the player's causes.
// test-reason: Uses the guest MCP server, recorded events and PostgreSQL scene replay.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { guestWorlds, journalOf, visitor } from "./guest-shared-world.js";
import { gallery, hall, hammer, keeper } from "./living-play.js";

const citation = (id: string) => "perceived:" + createHash("sha256").update(id).digest("hex");

// Leave the keeper free for rounds instead of seeking food.
const still = {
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
};

it("explains only the acts and reasons this player could notice", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const world = await start("why", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    bell: true,
    decisionAndTideIntervalMs: 600000n,
    behavior: still,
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
            {
              eventId: citation(await last("VisitorSpeech")),
              you: true,
              text: "You made this gesture.",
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
  const hidden = citation(await last("character.arrived"));
  expect(await open(token, hidden)).toEqual([]);
  expect(
    await run("play_why", { token, eventIds: [hidden, departure[0].eventId, "absent"] }),
  ).toMatchObject({
    events: departure,
    unknown: true,
    unknownEventIndexes: [0, 2],
  });
  expect(await run("play_why", { token, gameId: "absent" })).toMatchObject({
    score: null,
    unknown: true,
  });
});

it("tells who asked a resident only to those who heard, and a seated one's own move", async (ctx) => {
  const axe = "beacon.axe-01";
  const { call } = await (await guestWorlds(ctx.onTestFinished))("asked", true, undefined, {
    time: "play",
    behavior: still,
    modelsOff: true,
    policy: ({ entities, spaces }) => ({
      livingOnly: true,
      entities: entities.map((item) => ({
        ...item,
        ...(item.id === hammer && { media: { kind: "film", description: "A gull." } }),
        ...(item.id === axe && { light: true }),
        ...(item.id === keeper && { manner: { heeds: ["go", "light", "take"] } }),
      })),
      spaces: spaces.map((room) => (room.id === gallery ? { ...room, dark: true } : room)),
      games: [
        {
          id: "film",
          name: "Film",
          about: "Leave the film.",
          start: { on: "world" },
          players: { min: 1, max: 2 },
          turns: {
            pieces: [hammer],
            acts: ["take", "drop"],
            leaveOnExit: false,
            characters: [
              {
                actorId: keeper,
                fallback: ["take", "drop"],
                moves: [
                  {
                    type: "visitor.mobility",
                    payload: { action: { kind: "drop", objectId: hammer } },
                  },
                ],
              },
            ],
            phases: [{ id: "duel", rule: "ordered", end: { count: 2 } }],
          },
          endings: [
            {
              id: "broken",
              name: "Broken",
              how: "Break it.",
              says: "Broken.",
              when: { is: "thing-state", thing: hammer, state: "broken" },
              result: "win",
              others: "loss",
            },
          ],
        },
      ],
    }),
  });
  const run = async (name: string, args: object) => (await call(name, { ...args })).value;
  const ada = await run("play_start", {});
  const { token } = ada;
  const gameId = (await run("shared_games", { token })).playing[0].id;
  const why = async (
    token: string,
    text: string,
    items: { text: string; eventIds: string[] }[],
  ) => {
    const eventIds = items.find((item) => item.text === text)?.eventIds;
    expect(eventIds, JSON.stringify(items)).toBeDefined();
    return (await run("play_why", { token, eventIds })).events[0].why.explanation;
  };
  const { items } = await run("shared_commons", { token, gameId, kind: "game-pass" });
  expect(await why(token, "Keeper drops Hammer.", items)).toBe("It was their choice.");
  expect(await run("play_why", { token, thing: hammer })).toMatchObject({
    by: { id: keeper, name: "Keeper", kind: "inhabitant" },
  });
  const join = (name: string) => run("play_join", { invitation: ada.invitation, name });
  const bo = await join("Bo"),
    cy = await join("Cy");
  await run("play_act", { token: cy.token, action: { kind: "go", exit: "north" } });
  const ask = async (fields: object) => {
    const action = { kind: "ask", characterId: keeper, ...fields };
    const { outcome, items } = await run("play_act", { token, action });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      status: "committed",
      answer: { outcome: "done" },
    });
    return items;
  };
  await ask({ act: "light", thingId: axe });
  const taken = await ask({ act: "take", thingId: axe });
  await ask({ act: "go", exit: "north" });
  const seen = async (token: string) => (await run("play_look", { token })).items;
  expect(await why(token, "Keeper takes Axe.", taken)).toBe("You asked them to.");
  expect(await why(bo.token, "Keeper takes Axe.", await seen(bo.token))).toBe(
    `${visitor(ada.personaId).name} asked them to.`,
  );
  // Cy sees the light come in, from a room where the asking was not heard.
  const light = "Keeper carries a light in. Light reaches you now.";
  const arrivals = await seen(cy.token);
  expect(await why(cy.token, light, arrivals)).toBeUndefined();
  const { eventIds } = arrivals.find((item: { text: string }) => item.text === light);
  const [arrival] = (await run("play_why", { token: cy.token, eventIds })).events;
  expect(arrival.why).toMatchObject({ missed: true, causes: [] });
});
