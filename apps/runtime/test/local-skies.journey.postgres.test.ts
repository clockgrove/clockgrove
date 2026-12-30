// test-tier: 1
// test-seconds: 45
// test-claim: A guest sees the local rain, sunshine or world sky and feels its effect on a material.
// test-reason: Only the installed Worker projects guest looks after PostgreSQL-backed clock steps.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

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
          phases: [{ name: "day", startMs: 0n, lightBand: "bright", drying: true }],
          wetThreshold: 3000,
          discomfortThreshold: 6000,
          weatherSegments: [
            { durationMs: 180000n, rainIntensity: 0, temperatureBand: "mild" },
            {
              durationMs: 240000n,
              rainIntensity: 5000,
              temperatureBand: "freezing",
              chills: "freezing",
            },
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
    const { token } =
      sky === "sun"
        ? (await call("start_world", { entry: "one", time: "play" })).value
        : (await call("shared_join")).value;
    const step = async (weather: string, wetness: string, heat: string) => {
      await call("play_act", { token, action: { kind: "sleep", minutes: 1 } });
      const { look } = (await call("play_look", { token })).value;
      for (const [subject, fact, value] of [
        ["here", "sky", weather],
        [hammer, "wetness", wetness],
        [hammer, "heat", heat],
      ]) {
        expect(look.elementFacts).toContainEqual(expect.objectContaining({ subject, fact, value }));
      }
    };
    if (sky === "rain") await step("rain", "soaked", "cold");
    else await step(sky, "dry", "warm");
    if (sky === "sun") await step("sun", "dry", "warm");
    if (sky === "clear") await step("rain", "soaked", "cold");
  }
});
