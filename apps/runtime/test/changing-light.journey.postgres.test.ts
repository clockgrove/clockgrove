// test-tier: 1
// test-seconds: 25
// test-claim: Guests see night fall in the country house and see the lamp restore light once. Rain puts out an exposed electric lamp.
// test-reason: The living guest feed replays the shared clock and each visitor's acts from PostgreSQL.
import { expect, it, type TestContext } from "vitest";
import { hall, journey, hammer as lamp } from "./living-play.js";

function countryHouse(ctx: TestContext, soundOnly?: true) {
  return journey(ctx, {
    ...(soundOnly && { soundOnly }),
    dayLengthMs: 120_000n,
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      actLengths: { light: 0, extinguish: 0 },
      spaces: spaces.map((room) =>
        room.id === hall
          ? { ...room, name: "Country house", darkWhen: [{ phase: "night" }] }
          : room,
      ),
      entities: entities.map((item) =>
        item.id === lamp ? { ...item, name: "Lamp", light: { flame: false, heat: false } } : item,
      ),
    }),
  });
}

const minute = { kind: "sleep", minutes: 1 };

const notices = (lines: string[]) =>
  lines.flatMap((line) => line.match(/It is dark here now\.|Light reaches you now\./g) ?? []);

it("reports only effective light changes to the actor and a guest reading later", async (ctx) => {
  const { act, ada, run, see } = await countryHouse(ctx);
  const bo = await run("play_join", { name: "Bo" });
  expect(ada.look.light).toBe("dark");
  await act({ kind: "sleep", allowSkip: true }, undefined, bo.token);
  const play = async (action: object) => {
    const result = await run("play_act", { token: ada.token, action });
    expect(result.outcome).toMatchObject({ status: "committed" });
    return notices(result.perceived);
  };
  expect(await play(minute)).toEqual(["Light reaches you now."]);
  expect(await play(minute)).toEqual(["It is dark here now."]);
  expect(await play({ kind: "light", target: lamp })).toEqual(["Light reaches you now."]);
  expect(await play(minute)).toEqual([]);
  expect(await play({ kind: "extinguish", target: lamp })).toEqual([]);
  expect(notices((await see("play_look", bo.token)).perceived)).toEqual([
    "Light reaches you now.",
    "It is dark here now.",
    "Light reaches you now.",
  ]);
});

it("keeps a silent dawn out of a sound-only feed", async (ctx) => {
  const { ada, run } = await countryHouse(ctx, true);
  const dawn = await run("play_act", { token: ada.token, action: minute });
  expect(dawn.outcome).toMatchObject({ status: "committed" });
  expect(dawn.look.light).toBe("ambient");
  expect(dawn.perceived).toContain("Keeper moves about.");
  expect(notices(dawn.perceived)).toEqual([]);
});

it("rain puts out a water-sensitive electric lamp without material rules", async (ctx) => {
  const { act } = await journey(ctx, {
    facts: [],
    behavior: {
      environment: {
        schemaVersion: 1,
        dayLengthMs: 86_400_000n,
        phases: [{ name: "day", startMs: 0n, lightBand: "bright" }],
        wetThreshold: 3000,
        discomfortThreshold: 6000,
        weatherSegments: [
          { durationMs: 120_000n, rainIntensity: 0, temperatureBand: "mild" },
          { durationMs: 60_000n, rainIntensity: 5000, temperatureBand: "mild" },
        ],
      },
    },
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      actLengths: { light: 0 },
      spaces: spaces.map((room) => (room.id === hall ? { ...room, dark: true } : room)),
      entities: entities.map((item) =>
        item.id === lamp
          ? { ...item, name: "Lamp", light: { flame: false, heat: false, waterSensitive: true } }
          : item,
      ),
    }),
  });
  expect((await act({ kind: "light", target: lamp })).light).toBe("illuminated");
  const after = await act(minute);
  expect(after.light).toBe("dark");
});
