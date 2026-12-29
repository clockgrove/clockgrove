// test-tier: 1
// test-seconds: 12
// test-claim: Place and body facts follow senses, and only the lifter and a whispered recipient learn a secret.
// test-reason: The served guest tools, private receipts and other visitors' feeds share the PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("tells only what a visitor senses, tries or hears in confidence", async ({ onTestFinished }) => {
  const hall = "beacon.hall";
  const axe = "beacon.axe-01";
  const axeCondition = "hollow beneath the grip";
  const { call } = await (await guestWorlds(onTestFinished))("examining", true, undefined, {
    time: "play",
    policy: ({ spaces, entities }) => ({
      entities: entities.map((e) => (e.id === "beacon.desk" ? { ...e, cover: "behind" } : e)),
      notebook: true,
      carrying: true,
      spaces: spaces.map((room) => (room.id === "beacon.gallery" ? { ...room, dark: true } : room)),
    }),
    facts: [
      { subject: axe, fact: "condition", value: axeCondition, secret: true },
      { subject: axe, fact: "writing", value: "inside the handle", secret: true },
      { subject: "beacon.gallery", fact: "ground", value: "polished slate" },
      { subject: hall, fact: "ground", value: "gravel" },
      { subject: hall, fact: "passages", value: "two winding paths" },
      { subject: hall, fact: "weather", value: "windy" },
      { subject: "beacon.hammer", fact: "mass", value: 150000, secret: true },
      { subject: "visitor", fact: "hands", value: 2 },
      { subject: "visitor", fact: "height", value: "tall" },
      { subject: "visitor", fact: "strength", value: "strong", secret: true },
    ],
  });
  const a = (await call("start_world", { entry: "invited" })).value;
  const join = async () => (await call("enter_world", { invitation: a.invitation })).value;
  const b = await join(),
    c = await join();
  const run = async (player: { token: string }, tool: string, args = {}) =>
    (await call(tool, { token: player.token, ...args })).value;
  const examine = async (player: { token: string }, target: string) =>
    (await run(player, "shared_examine", { target })).outcome;
  const carry = async (act: string, thingId: string) =>
    (await run(a, "shared_carry", { act, thingId })).outcome;
  expect((await examine(a, "here")).examined.facts).toEqual([
    {
      fact: "weather",
      value: "windy",
      senses: ["sight", "smell", "hearing"],
      words: "Here it is windy.",
    },
    {
      fact: "ground",
      value: "gravel",
      senses: ["sight", "touch"],
      words: "The ground here is gravel.",
    },
    {
      fact: "passages",
      value: "two winding paths",
      senses: ["sight", "hearing"],
      words: "The ways on are two winding paths.",
    },
  ]);
  expect(JSON.stringify(await examine(a, axe))).not.toContain(axeCondition);
  expect(await carry("pickup", "beacon.hammer")).toMatchObject({
    status: "refused",
    code: "too-much",
    reason: expect.stringContaining("It is very heavy, a strain to lift."),
  });
  const lifted = await carry("pickup", axe);
  expect(lifted.examined.facts).toEqual([
    {
      fact: "condition",
      value: axeCondition,
      senses: ["touch"],
      words: "It is hollow beneath the grip.",
    },
  ]);
  expect((await examine(b, a.personaId)).examined.facts).toEqual([
    { fact: "hands", value: 2, senses: ["sight"], words: "They have two hands." },
    { fact: "height", value: "tall", senses: ["sight"], words: "They are tall." },
    { fact: "carries", value: "Axe", senses: ["sight"], words: "They carry Axe." },
  ]);
  expect(JSON.stringify(await run(a, "shared_notebook"))).toContain(axeCondition);
  expect(JSON.stringify(await run(b, "shared_look"))).not.toContain(axeCondition);
  await run(a, "shared_whisper", { personId: b.personaId, text: lifted.examined.text });
  expect((await run(b, "shared_look")).speech).toMatchObject([
    { private: true, text: "It is hollow beneath the grip." },
  ]);
  expect(await carry("drop", axe)).toMatchObject({ status: "committed" });
  const after = await examine(c, axe);
  expect(after.status).toBe("committed");
  expect(JSON.stringify(after)).not.toContain(axeCondition);
  expect(JSON.stringify(await run(c, "shared_look"))).not.toContain(axeCondition);
  expect(JSON.stringify(await run(c, "shared_notebook"))).not.toContain(axeCondition);
  const known = (await run(b, "shared_look")).people.find(
    ({ id }: { id: string }) => id === c.personaId,
  );
  expect(known.name).toBeTruthy();
  expect((await examine(b, known.id)).status).toBe("committed");
  expect(
    (await run(c, "play_act", { action: { kind: "hide", target: "beacon.desk" } })).outcome.status,
  ).toBe("committed");
  for (const target of [known.name, known.id]) {
    expect(await examine(b, target)).toMatchObject({ status: "refused", code: "unknown-target" });
  }
  await run(a, "shared_go", { exit: "north" });
  expect(JSON.stringify(await carry("pickup", "beacon.hammer"))).not.toContain("a strain to lift");
  expect(await examine(b, a.personaId)).toMatchObject({ code: "unknown-target" });
  const dark = (await examine(a, "here")).examined;
  expect(dark.name).toBe("Darkness");
  expect(dark.facts).toEqual([
    {
      fact: "ground",
      value: "polished slate",
      senses: ["touch"],
      words: "The ground here is polished slate.",
    },
  ]);
});
