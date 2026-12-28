// test-tier: 1
// test-seconds: 30
// test-claim: A look and examination tell only sensed material, rain and water facts.
// test-reason: Guest play crosses the installed pack, Worker and PostgreSQL in both world modes.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("sees softened wax and an empty holder, smells char and senses rain and depth", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const cup = "beacon.axe-01",
    wax = "beacon.desk",
    wood = "beacon.hammer";
  const { call } = await start("readings", true, undefined, {
    time: "play",
    steadyWeather: true,
    elementClasses: [
      { material: "beeswax", class: "wax", status: "confirmed" },
      { material: "oak", class: "wood", status: "confirmed" },
    ],
    facts: [
      { subject: cup, fact: "capacity", value: 3 },
      { subject: wax, fact: "heat", value: "hot", status: "sealed" },
      { subject: wax, fact: "material", value: "beeswax" },
      { subject: wax, fact: "wetness", value: "damp", status: "sealed" },
      { subject: "beacon.hall", fact: "sky", value: "rain" },
      { subject: "beacon.hall", fact: "water", value: "shallow" },
      { subject: wood, fact: "heat", value: "charred", status: "sealed" },
      { subject: wood, fact: "material", value: "oak" },
      { subject: "visitor", fact: "senses", value: ["sight", "smell", "hearing"] },
    ],
  });
  for (const player of [
    (await call("shared_join")).value,
    (await call("start_world", { entry: "one", time: "play" })).value,
  ]) {
    const { token } = player;
    const { look } = (await call("play_look", { token })).value;
    const examine = async (target: string) =>
      (await call("play_act", { token, action: { kind: "examine", target } })).value.outcome
        .examined;
    const readings = [
      [wax, "heat", "hot", ["sight"], "It is hot and has gone soft."],
      [wood, "heat", "charred", ["sight", "smell"], "It is charred."],
      [cup, "holds", "nothing", ["sight"], "It is empty."],
      [cup, "amount", 0, ["sight"], "It holds 0 of 3 measures."],
      ["here", "sky", "rain", ["sight", "hearing"], "Rain falls here."],
      ["here", "water", "shallow", ["sight"], "Shallow water covers the ground here."],
    ] as const;
    for (const target of [wax, wood, cup, "here"]) {
      const examined = await examine(target);
      for (const [subject, fact, value, senses, words] of readings) {
        if (subject !== target) continue;
        expect(look.elementFacts).toContainEqual({ subject, fact, value, senses, words });
        expect(examined.facts).toContainEqual({ fact, value, senses, words });
        expect(examined.text).toContain(words);
      }
      expect(JSON.stringify(examined)).not.toContain("damp");
    }
    expect(JSON.stringify(look)).not.toContain("damp");
  }
});

it("feels dampness and contents in hand without seeing how many measures", async ({
  onTestFinished,
}) => {
  const cup = "beacon.axe-01";
  const { call } = await (await guestWorlds(onTestFinished))("touch", true, undefined, {
    time: "play",
    steadyWeather: true,
    facts: [
      { subject: cup, fact: "amount", value: 2 },
      { subject: cup, fact: "capacity", value: 3 },
      { subject: cup, fact: "holds", value: "water" },
      { subject: cup, fact: "wetness", value: "damp", status: "sealed" },
      { subject: "visitor", fact: "senses", value: ["touch"] },
    ],
  });
  const { token } = (await call("shared_join")).value;
  const act = async (action: object) => (await call("play_act", { token, action })).value;
  const { look } = await act({ kind: "carry", act: "pickup", thingId: cup });
  const { examined } = (await act({ kind: "examine", target: cup })).outcome;
  for (const [fact, value, words] of [
    ["wetness", "damp", "It feels damp."],
    ["holds", "water", "It holds water."],
  ]) {
    const reading = { fact, value, words, senses: ["touch"] };
    expect(look.elementFacts).toContainEqual({ subject: cup, ...reading });
    expect(examined.facts).toContainEqual(reading);
  }
  expect(JSON.stringify([look.elements, look.elementFacts, examined])).not.toMatch(
    /"amount"|measures/,
  );
});
