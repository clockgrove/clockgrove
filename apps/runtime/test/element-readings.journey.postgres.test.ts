// test-tier: 1
// test-seconds: 30
// test-claim: A look and examination tell only sensed material, rain and water facts.
// test-reason: Guest play crosses the installed pack, Worker and PostgreSQL in both world modes.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("sees softened wax and an empty holder, smells char, senses rain and depth and feels contents in hand", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const cup = "beacon.axe-01",
    wax = "beacon.desk",
    wood = "beacon.hammer";
  const { call } = await start("readings", true, undefined, {
    time: "play",
    steadyWeather: true,
    behavior: {
      environment: {
        schemaVersion: 1,
        dayLengthMs: 86_400_000n,
        phases: [{ name: "day", startMs: 0n, lightBand: "bright" }],
        wetThreshold: 3000,
        discomfortThreshold: 6000,
        // The lighthouse clock starts at 100 seconds. Rain starts at 120 and stops at 180.
        weatherSegments: [
          { durationMs: 120_000n, rainIntensity: 0, temperatureBand: "mild" },
          { durationMs: 60_000n, rainIntensity: 5000, temperatureBand: "cool" },
        ],
      },
    },
    elementClasses: [
      { material: "beeswax", class: "wax", status: "confirmed" },
      { material: "oak", class: "wood", status: "confirmed" },
    ],
    facts: [
      { subject: cup, fact: "capacity", value: 3 },
      { subject: wax, fact: "heat", value: "hot", status: "sealed" },
      { subject: wax, fact: "material", value: "beeswax" },
      { subject: wax, fact: "wetness", value: "damp", status: "sealed" },
      { subject: "beacon.hall", fact: "sky", value: "clear" },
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
    const rain = {
      fact: "sky",
      value: "rain",
      senses: ["sight", "hearing"],
      words: "Rain falls here.",
    };
    const sleep = () => call("play_act", { token, action: { kind: "sleep", minutes: 1 } });
    await sleep();
    const wet = (await call("play_look", { token })).value.look;
    expect(wet.elementFacts).toContainEqual({ subject: "here", ...rain });
    const here = await examine("here");
    expect(here.facts).toContainEqual(rain);
    expect(here.text).toContain(rain.words);
    await sleep();
    const dry = (await call("play_look", { token })).value.look;
    expect(dry.elementFacts).not.toContainEqual(expect.objectContaining({ value: "rain" }));
    expect((await examine("here")).text).not.toContain(rain.words);
  }
  // A different pack gives the visitor touch alone. Reuse the Worker build.
  const touch = await start("touch", true, undefined, {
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
  const { token } = (await touch.call("shared_join")).value;
  const act = async (action: object) => (await touch.call("play_act", { token, action })).value;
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

it("plays local skies in a town and a private world", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const hammer = "beacon.hammer";
  for (const sky of ["rain", "sun", "clear"]) {
    const { call } = await start(`sky-${sky}`, true, undefined, {
      time: "play",
      steadyWeather: true,
      decisionAndTideIntervalMs: 60000n,
      behavior: {
        environment: {
          schemaVersion: 1,
          dayLengthMs: 86400000n,
          phases: [{ name: "day", startMs: 0n, lightBand: "bright" }],
          wetThreshold: 3000,
          discomfortThreshold: 6000,
          weatherSegments: [
            { durationMs: 180000n, rainIntensity: 0, temperatureBand: "mild" },
            { durationMs: 240000n, rainIntensity: 5000, temperatureBand: "freezing" },
          ],
        },
      },
      elementClasses: [{ material: "linen", class: "cloth", status: "confirmed" }],
      facts: [
        { subject: "beacon.hall", fact: "sky", value: sky },
        { subject: hammer, fact: "material", value: "linen" },
        { subject: hammer, fact: "wetness", value: "damp" },
        { subject: "visitor", fact: "senses", value: ["sight", "touch", "hearing"] },
      ],
    });
    for (const { token } of [
      (await call("shared_join")).value,
      (await call("start_world", { entry: "one", time: "play" })).value,
    ]) {
      const step = async (weather: string, wetness: string, heat: string) => {
        await call("play_act", { token, action: { kind: "sleep", minutes: 1 } });
        const { look } = (await call("play_look", { token })).value;
        for (const [subject, fact, value] of [
          ["here", "sky", weather],
          [hammer, "wetness", wetness],
          [hammer, "heat", heat],
        ]) {
          expect(look.elementFacts).toContainEqual(
            expect.objectContaining({ subject, fact, value }),
          );
        }
      };
      if (sky === "rain") await step("rain", "soaked", "cold");
      else await step(sky, "dry", "warm");
      if (sky === "sun") await step("sun", "dry", "warm");
      if (sky === "clear") await step("rain", "soaked", "cold");
    }
  }
});
