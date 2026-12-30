// test-tier: 1
// test-seconds: 22
// test-claim: With models off a guest and a program read their own needs, care for themselves and each other, and confirm a fatal step.
// test-reason: The clock, private warning and visitor identities cross MCP, the Worker and PostgreSQL.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("cares for two players without models", async ({ onTestFinished }) => {
  const axe = "beacon.axe-01",
    food = "beacon.hammer",
    water = axe;
  const { call, world } = await (await guestWorlds(onTestFinished))("care", true, undefined, {
    modelsOff: true,
    time: "play",
    steadyWeather: true,
    behavior: {
      wetnessPerInterval: 10000,
      environment: {
        schemaVersion: 1,
        dayLengthMs: 86_400_000n,
        phases: [{ name: "day", startMs: 0n, lightBand: "bright" }],
        wetThreshold: 3000,
        discomfortThreshold: 6000,
        // Full rain reaches discomfort after 60% of the lighthouse's one-minute interval.
        weatherSegments: [
          { durationMs: 220_000n, rainIntensity: 0, temperatureBand: "mild" },
          { durationMs: 600_000n, rainIntensity: 10000, temperatureBand: "cool" },
        ],
      },
      wellbeing: {
        schemaVersion: 1,
        urgentHunger: 100,
        urgentThirst: 50,
        thirstPerInterval: 50,
        healthLossPerInterval: 10000,
        healthRecoveryPerInterval: 50,
        criticalHealth: 2000,
      },
    },
    stacks: { hammer: ["food", 100], "axe-01": ["water", 100] },
    policy: {
      playerNeeds: { clothing: [axe], diagnosis: "aid" },
      knowHow: [
        {
          id: "aid",
          name: "First aid",
          opens: [{ use: "pry", targetId: "beacon.chest" }],
          readIn: ["beacon.desk"],
        },
      ],
      harm: true,
      // Isolate the relief and treatment from the next interval of exposure.
      actLengths: { care: 0 },
      carrying: true,
    },
  });
  const program = new Client({ name: "messages", version: "1.0.0" });
  onTestFinished(() => program.close());
  await program.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", world.origin), {
      requestInit: { headers: { "Clockgrove-Program": world.owner.credential } },
    }),
  );
  const send = async (name: string, args: object = {}) => {
    const result = await program.callTool({
      name,
      arguments: { ...(name === "play_join" ? { guest: "ada" } : { token }), ...args },
    });
    const text = (result.content as { text: string }[])[0]!.text;
    expect(result.isError, text).not.toBe(true);
    return JSON.parse(text);
  };
  const ada = await send("play_join", { name: "Ada" });
  const { token, personaId } = ada;
  const act = async (action: object | string) => {
    const result =
      typeof action === "string"
        ? await send("play_act", { words: action })
        : (await call("play_act", { token, action })).value;
    expect(result.outcome, JSON.stringify([action, result.outcome ?? result.error])).toMatchObject({
      status: "committed",
    });
    return result;
  };
  const first = await send("play_look");
  expect(first.look.condition).toMatchObject({
    hunger: 0,
    thirst: 0,
    wetness: 0,
    health: 10000,
    ill: false,
    injured: false,
    cold: false,
    thresholds: [],
  });
  expect(first.may.act).toContainEqual({ kind: "rest", minutes: 1 });
  const take = (thingId: string) => act({ kind: "carry", act: "pickup", thingId });
  expect((await take(axe)).may.act).toContainEqual({ kind: "wear", objectId: axe });
  const worn = await act("put on Axe");
  expect(worn.look.condition.worn).toEqual([axe]);
  expect(worn.may.act).toContainEqual({ kind: "remove", objectId: axe });
  expect((await act({ kind: "remove", objectId: axe })).look.condition.worn).toEqual([]);
  await take(food);

  const hungry = await act("rest for 3 minutes");
  expect(hungry.look.condition).toMatchObject({
    hungry: true,
    thirsty: true,
    ill: true,
    fatal: true,
    text: expect.stringContaining("became hungry"),
  });
  expect(hungry.look.condition.thresholds).toContainEqual({
    need: "thirsty",
    entered: true,
    at: expect.any(String),
  });
  expect(hungry.look.condition.text).toContain("became ill.");
  expect(hungry.may.act, JSON.stringify({ personaId, care: hungry.look.care })).toEqual(
    expect.arrayContaining([
      { kind: "eat", objectId: food },
      { kind: "drink", objectId: water },
      { kind: "treat", personaId },
      { kind: "fatal" },
    ]),
  );
  expect((await send("play_look")).look.condition.text).toContain("At 256000 ms you became cold.");
  const fed = (await act("eat Hammer")).look.condition;
  expect(fed.hunger).toBe(0);
  expect(fed.thresholds).toContainEqual({ need: "hungry", entered: false, at: expect.any(String) });
  expect(fed.text).toContain("stopped being hungry");
  expect((await act({ kind: "drink", objectId: water })).look.condition.thirst).toBe(0);
  const ben = (await call("play_join", { name: "Ben", allowSkip: true })).value;
  expect(ben.may.act).toEqual(
    expect.arrayContaining([
      { kind: "observe", personaId },
      { kind: "treat", personaId },
    ]),
  );
  const friend = async (words: string) =>
    (await call("play_act", { token: ben.token, words })).value.outcome;
  expect((await friend("look at Ada")).signs).toEqual({
    ill: true,
    injured: false,
    treated: false,
    dead: false,
    worn: [],
  });
  await act("put on Axe");
  expect((await send("play_look")).look.condition.text).toContain(
    "At 300000 ms you stopped being cold.",
  );
  const examine = async () =>
    (await call("shared_examine", { token: ben.token, target: personaId, sense: "look" })).value
      .outcome.examined.text;
  const glance = (await call("play_look", { token: ben.token })).value.look.visibleFacts;
  expect(glance).toContainEqual({
    subject: personaId,
    fact: "wears",
    value: "Axe",
    words: "They wear Axe.",
    senses: ["sight"],
  });
  expect(glance).toContainEqual({
    subject: personaId,
    fact: "condition",
    value: "ill",
    words: "They look ill.",
    senses: ["sight"],
  });
  expect(JSON.stringify(glance)).not.toContain("diagnosis");
  const visible = await examine();
  expect(visible).toContain("They wear Axe.");
  expect(visible).toContain("They look ill.");
  expect(visible).not.toContain("critical decline");
  const typed = async (action: object) =>
    (await call("play_act", { token: ben.token, action })).value.outcome;
  expect(await typed({ kind: "observe", personaId: "absent" })).toMatchObject({
    status: "refused",
    code: "unavailable",
  });
  expect((await typed({ kind: "read", objectId: "beacon.desk" })).status).toBe("committed");
  const observed = await typed({ kind: "observe", personaId });
  expect(observed.signs.causes).toEqual({
    illness: expect.any(String),
  });
  const diagnosis = "The illness appears to have followed a critical decline in health.";
  expect(await examine()).toContain(diagnosis);
  expect(observed.text).toContain("Signs suggest dehydration contributed.");
  expect(observed.text).toContain(diagnosis);
  expect(observed.text).toContain("There is no sign of treatment.");
  expect((await friend("treat Ada")).status).toBe("committed");
  const treated = (await send("play_look")).look.condition;
  expect(treated.ill).toBe(false);
  expect(treated.text).toContain("stopped being ill.");
  expect((await act({ kind: "injure", agree: ["harm"] })).look.condition.injured).toBe(true);
  const hurt = await examine();
  expect(hurt).toContain("They look hurt.");
  expect(hurt).toContain("The injury is treatable. Its cause is unclear.");
  expect((await send("play_look")).look.condition.text).toContain("became hurt.");
  expect((await act({ kind: "condition" })).look.condition.injured).toBe(true);
  expect((await act({ kind: "treat", personaId })).look.condition.injured).toBe(false);
  expect((await send("play_look")).look.condition.text).toContain("stopped being hurt.");
  expect(await examine()).toContain(
    "They show signs of treatment. Treatment has cleared the visible symptoms.",
  );
  await act({ kind: "rest", minutes: 4 });
  expect((await friend("treat myself")).status).toBe("committed");
  const warning = await send("play_act", { words: "take the fatal step" });
  expect(warning.outcome).toMatchObject({
    code: "confirmation-required",
    reason: expect.stringContaining("permanently"),
    confirm: expect.any(String),
  });
  const wrong = await call("play_act", {
    token: ben.token,
    action: { kind: "fatal", confirm: warning.outcome.confirm },
  });
  expect(wrong.value.outcome.status).toBe("refused");
  await act("confirm fatal " + warning.outcome.confirm);
  expect(await examine()).toContain("They appear dead.");
});
