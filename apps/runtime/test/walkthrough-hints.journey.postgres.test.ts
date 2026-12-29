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
  const routes = await start("routes", true, undefined, {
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
  const { call } = routes;
  async function play(game: string, { call } = routes) {
    const { token, personaId } = (await call("play_join")).value;
    const began = await call("play_act", { token, action: { kind: "game-start", game } });
    expect(began.value.outcome, began.text).toMatchObject({ status: "committed" });
    return {
      token,
      personaId,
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

  const chest = "beacon.chest";
  const detour = await start("detour", true, undefined, {
    time: "play",
    refereeScript: {
      "Go through the “stairs” exit.": cleared,
      "Go through the “north” exit.": cleared,
    },
    policy: ({ spaces, mobility }) => ({
      games: [game("detour", atTower)],
      carrying: true,
      mobility: {
        ...mobility,
        archetypes: mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
      spaces: spaces.map(({ denyEntry, ...space }) => ({
        ...space,
        exits:
          space.id === "beacon.hall"
            ? [
                { name: "stairs", to: "beacon.tower", way: { emptyHanded: true } },
                { name: "north", to: "beacon.gallery" },
              ]
            : space.id === "beacon.gallery"
              ? [{ name: "up", to: "beacon.tower" }]
              : [],
      })),
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20000 },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
  });
  const bearer = await play("detour", detour);
  expect(await bearer.ask()).toBe("Go through the “stairs” exit.");
  const friend = (await detour.call("play_join")).value;
  const offer = await detour.call("play_act", {
    token: friend.token,
    action: { kind: "lift", objectId: chest, personId: bearer.personaId },
  });
  expect(offer.value.outcome, offer.text).toMatchObject({ status: "committed" });
  const accepted = await detour.call("play_act", {
    token: bearer.token,
    action: { kind: "accept", help: "lift", objectId: chest, personId: friend.personaId },
  });
  expect(accepted.value.outcome, accepted.text).toMatchObject({ status: "committed" });
  expect(await bearer.ask()).toBe("Go through the “north” exit.");

  const objects = await start("objects", true, undefined, {
    time: "play",
    stacks: { hammer: ["nail", 2] },
    refereeScript: {
      "Use Desk to consume Hammer.": cleared,
      "Take Axe from Chair.": cleared,
      "There is no way back.": cleared,
    },
    policy: (policy) => ({
      spaces: policy.spaces.map((space) => ({ ...space, exits: [] })),
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chair-kind" ? { ...kind, container: { open: true } } : kind,
        ),
      },
      entities: policy.entities.map((item) => {
        if (item.id === "beacon.desk") return { ...item, toolUses: ["consume"] };
        if (item.id === "beacon.hammer")
          return { ...item, targetUses: ["consume"], visitorUses: ["consume"] };
        return item;
      }),
      games: [
        game("empty", { is: "thing-state", thing: "beacon.hammer", state: "consumed" }),
        game("stow", { is: "thing-inside", thing: "beacon.hammer", container: "beacon.chair" }),
      ],
    }),
  });
  const empty = await play("empty", objects);
  expect.soft(await empty.ask()).toBe("Use Desk to consume Hammer.");
  const stow = await play("stow", objects);
  for (const thingId of ["beacon.axe-01", "beacon.hammer"]) {
    const pickup = await objects.call("shared_carry", {
      token: stow.token,
      act: "pickup",
      thingId,
    });
    expect(pickup.value.outcome, pickup.text).toMatchObject({ status: "committed" });
    if (thingId === "beacon.axe-01") {
      const put = await objects.call("play_act", {
        token: stow.token,
        action: { kind: "put", objectId: thingId, containerId: "beacon.chair" },
      });
      expect(put.value.outcome, put.text).toMatchObject({ status: "committed" });
    }
  }
  expect(await stow.ask()).toBe("Take Axe from Chair.");
});
