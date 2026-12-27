// test-tier: 0
// test-seconds: 1
// test-claim: A timed living command loads a pack's material facts and replays the impact of a fallen beam.
import { expect, it } from "vitest";
import { elementSource } from "../../simulator/test/fixtures/elements-game.js";
import { living } from "./living-lighthouse.js";

it("takes the weight and breaking point from the installed pack at a world deadline", async () => {
  const source = await elementSource(
    [
      ["chair", "mass", 30000],
      ["chair", "material", "pine"],
      ["chest", "mass", 5000],
      ["chest", "material", "straw"],
      ["chest", "heat", "burning"],
      ["glass", "mass", 500],
      ["glass", "material", "clay"],
    ],
    {
      fire: true,
      structure: [
        { id: "beacon.glass", part: "post", bears: 100000 },
        { id: "beacon.chest", part: "post", bears: 50000, restsOn: ["beacon.glass"] },
        { id: "beacon.chair", part: "beam", bears: 1000, restsOn: ["beacon.chest"] },
      ],
    },
  );
  const world = await living(source);
  let interval = 0n;
  world.set((state) => {
    interval = state.elements!.intervalMs;
    return state;
  });
  const result = await world.act("ada", "world.advance", {
    targetTime: world.now() + interval,
    maxInputs: 64,
    maxEvents: 1024,
  });
  expect(result.refusal).toBeUndefined();
  expect(
    result.told.flatMap((event) =>
      event.type === "structure.damaged" ? [event.payload.change?.to] : [],
    ),
  ).toEqual(["fallen", "broken"]);
  expect(world.thing("beacon.glass")).toBeUndefined();
  expect(world.thing("beacon.chair")?.damage?.fallen).toBeDefined();
});
