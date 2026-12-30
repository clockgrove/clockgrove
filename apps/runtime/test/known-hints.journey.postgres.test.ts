// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: With models off a guest can get help about visible and personally discovered things without revealing hidden names or ids.
import { expect, it } from "vitest";
import { guestWorlds, poster } from "./guest-shared-world.js";

it("releases known names without a model and keeps discoveries personal", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world } = await start("known", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: (policy) => ({
      entities: policy.entities.map((item) => {
        if (item.id === "beacon.axe-01") return { ...item, discoverBy: "touch" };
        if (item.id === "beacon.master")
          return { ...item, name: "Bettany Crake", discoverBy: "listen" };
        return item;
      }),
      games: [
        {
          id: "tools",
          name: "Tools",
          about: "Find tools.",
          players: { min: 1, max: 2 },
          start: { on: "players" },
          endings: [
            {
              id: "late",
              name: "Late",
              how: "Time passes.",
              says: "Time is up.",
              when: { is: "elapsed", ms: 300000 },
              result: "neither",
            },
          ],
          score: {
            name: "Tools",
            points: [
              { id: "hammer", worth: 1, when: { is: "player-holds", thing: "beacon.hammer" } },
            ],
          },
          hints: [
            {
              point: "hammer",
              nudge: "Look at the Hammer.",
              pointer: "Pick up the AXE!",
              answer: "Use beacon.axe-01.",
            },
            {
              nudge: "Use beacon.hammer.",
              pointer: "Ask Bettany for the key.",
              answer: "Take the axes.",
            },
          ],
          hintFallback: "Look again.",
        },
      ],
    }),
  });
  async function begin() {
    const { token, personaId } = (await call("play_join")).value;
    const act = async (action: object) => {
      const result = await call("play_act", { token, action });
      expect(result.value.outcome, result.text).toMatchObject({ status: "committed" });
    };
    return {
      token,
      personaId,
      act,
      ask: async (level: string) => (await call("play_hint", { token, level })).value.hint.text,
    };
  }
  const ada = await begin();
  await ada.act({ kind: "game-start", game: "tools" });
  const gameId = (await call("play_games", { token: ada.token })).value.playing[0].id;
  const bo = await begin();
  await ada.act({ kind: "game-invite", gameId, personaId: bo.personaId });
  await bo.act({ kind: "game-join", gameId });
  expect(await ada.ask("nudge")).toBe("Look at the Hammer.");
  expect(await ada.ask("pointer")).toBe("Look again.");
  expect(await ada.ask("answer")).toBe("Look again.");
  const rulings = await poster(world.origin)(
    "/v1/runtime/visitors/hint-history",
    { version: 1, ...world.scope },
    world.owner.credential,
  );
  expect(((await rulings.json()) as { history: object[] }).history[0]).toMatchObject({
    modelStatus: "off",
    ruling: "unknown-name",
  });
  await ada.act({ kind: "touch" });
  expect(await ada.ask("pointer")).toBe("Pick up the AXE!");
  expect(await ada.ask("answer")).toBe("Look again.");
  expect(await bo.ask("pointer")).toBe("Look again.");
  const pickup = await call("shared_carry", {
    token: bo.token,
    act: "pickup",
    thingId: "beacon.hammer",
  });
  expect(pickup.value.outcome, pickup.text).toMatchObject({ status: "committed" });
  const replies = [await bo.ask("nudge"), await bo.ask("pointer"), await bo.ask("answer")];
  expect(replies).toEqual(["Use beacon.hammer.", "Look again.", "Look again."]);
});
