// test-tier: 0
// test-seconds: 7
// test-claim: With models off a guest can get help about visible and personally discovered things without revealing hidden names or ids.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("releases known names without a model and keeps discoveries personal", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("known", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: (policy) => ({
      entities: policy.entities.map((item) =>
        item.id === "beacon.axe-01" ? { ...item, discoverBy: "touch" } : item,
      ),
      games: [
        {
          id: "tools",
          name: "Tools",
          about: "Find tools.",
          players: { min: 1, max: 1 },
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
          hints: [
            {
              nudge: "Look at the Hammer.",
              pointer: "Pick up the AXE!",
              answer: "Use beacon.axe-01.",
            },
          ],
          hintFallback: "Look again.",
        },
      ],
    }),
  });
  async function begin() {
    const { token } = (await call("play_join")).value;
    const act = async (action: object) => {
      const result = await call("play_act", { token, action });
      expect(result.value.outcome, result.text).toMatchObject({ status: "committed" });
    };
    await act({ kind: "game-start", game: "tools" });
    return {
      act,
      ask: async (level: string) => (await call("play_hint", { token, level })).value.hint.text,
    };
  }
  const ada = await begin();
  expect(await ada.ask("nudge")).toBe("Look at the Hammer.");
  expect(await ada.ask("pointer")).toBe("Look again.");
  expect(await ada.ask("answer")).toBe("Look again.");
  await ada.act({ kind: "touch" });
  expect(await ada.ask("pointer")).toBe("Pick up the AXE!");
  expect(await ada.ask("answer")).toBe("Look again.");
  expect(await (await begin()).ask("pointer")).toBe("Look again.");
});
