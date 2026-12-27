// test-tier: 0
// test-seconds: 7
// test-claim: Living hints follow the shortest win from here, screen each level and distinguish a dead end from a cutoff.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("finds the next act, screens it and distinguishes exhaustion from a cutoff", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const cleared = { kind: "act", act: {}, answers: { first: "no" } } as const;
  const atTower = { is: "player-in", space: "beacon.tower" };
  function game(id: string, when: object, maxAttempts = 100) {
    return {
      id,
      name: id,
      about: "Find a way.",
      players: { min: 1, max: 1 },
      start: { on: "players" },
      endings: [
        { id: "home", name: "Home", how: "Find home.", says: "Home!", when, result: "win" },
      ],
      walkthroughHints: { unwinnable: "There is no way back.", maxAttempts },
      hintFallback: "Think again.",
    };
  }
  const { call } = await start("routes", true, undefined, {
    time: "play",
    refereeScript: {
      "Look for a way out.": cleared,
      "Consider the way marked “stairs”.": cleared,
      "Go through the “stairs” exit.": cleared,
      "Go through the “up” exit.": cleared,
      "Consider the way marked “up”.": { ...cleared, answers: { first: "yes" } },
      "There is no way back.": cleared,
      "Pick up Hammer.": cleared,
      "Wait 5 minutes.": cleared,
      "Feel around here.": cleared,
      "Pick up Axe.": cleared,
    },
    policy: (policy) => ({
      entities: policy.entities.map((item) =>
        item.id === "beacon.axe-01" ? { ...item, discoverBy: "touch" } : item,
      ),
      games: [
        game("hidden", { is: "player-holds", thing: "beacon.axe-01" }),
        game("race", atTower),
        game("patience", { is: "elapsed", ms: 300000 }),
        game("limited", atTower, 1),
        game("fetch", { is: "all", of: [atTower, { is: "player-holds", thing: "beacon.hammer" }] }),
      ],
      spaces: policy.spaces.map(({ denyEntry, ...space }) => ({
        ...space,
        exits:
          space.id === "beacon.hall"
            ? [
                { name: "north", to: "beacon.gallery" },
                { name: "stairs", to: "beacon.tower" },
              ]
            : space.id === "beacon.gallery"
              ? [
                  { name: "up", to: "beacon.tower" },
                  { name: "slide", to: "beacon.store" },
                ]
              : [],
      })),
    }),
  });
  async function play(game: string) {
    const { token } = (await call("play_join")).value;
    const began = await call("play_act", { token, action: { kind: "game-start", game } });
    expect(began.value.outcome, began.text).toMatchObject({ status: "committed" });
    return {
      token,
      async ask(level = "answer") {
        const result = await call("play_hint", { token, level });
        return result.value.hint?.text ?? result.text;
      },
      async go(exit: string) {
        const result = await call("shared_go", { token, exit });
        expect(result.value.outcome, result.text).toMatchObject({ status: "committed" });
      },
    };
  }
  const race = await play("race");
  expect(await race.ask("nudge")).toBe("Look for a way out.");
  expect(await race.ask("pointer")).toBe("Consider the way marked “stairs”.");
  expect(await race.ask()).toBe("Go through the “stairs” exit.");
  await race.go("north");
  expect(await race.ask("pointer")).toBe("Think again.");
  expect(await race.ask()).toBe("Go through the “up” exit.");
  await race.go("slide");
  expect(await race.ask()).toBe("There is no way back.");
  expect(await (await play("limited")).ask()).toBe("Think again.");
  const fetch = await play("fetch");
  expect(await fetch.ask()).toBe("Pick up Hammer.");
  const took = await call("shared_carry", {
    token: fetch.token,
    act: "pickup",
    thingId: "beacon.hammer",
  });
  expect(took.value.outcome, took.text).toMatchObject({ status: "committed" });
  expect(await fetch.ask()).toBe("Go through the “stairs” exit.");
  expect(await (await play("patience")).ask()).toBe("Wait 5 minutes.");
  const hidden = await play("hidden");
  expect(await hidden.ask()).toBe("Feel around here.");
  const felt = await call("play_act", { token: hidden.token, action: { kind: "touch" } });
  expect(felt.value.outcome, felt.text).toMatchObject({ status: "committed" });
  expect(await hidden.ask()).toBe("Pick up Axe.");
});
