// test-tier: 1
// test-seconds: 40
// test-reason: Repeated local PNG renders follow two visitors through lit and dark rooms.
// test-claim: Living pictures compare the player's own consecutive looks, even between dark places.

import { expect, it } from "vitest";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("draws arrivals, departures, taking, lighting and movement between dark places", async () => {
  const { factory } = recordedFactory();
  await lighthouseWorld(
    "",
    async ({ tool, answers, last }) => {
      const { token } = await tool("play_join", { name: "Ada" });
      const picture = async (action?: Body) => {
        const result = await tool(action ? "play_act" : "play_look", {
          token,
          action,
          turnMedia: "pictures",
          presents: "pictures",
        });
        if (action) expect(result.outcome.status).toBe("committed");
        expect(last.carried).toMatchObject({
          type: "image",
          mimeType: "image/png",
          data: expect.stringMatching(/^iVBOR/),
        });
        return JSON.parse(answers.at(-1)!).content[1].text;
      };
      await tool("play_look", { token });
      const bo = await tool("play_join", { name: "Bo" });
      expect(await picture()).toContain("Since your last look: now with you: Bo.");
      await tool("play_act", { token: bo.token, action: { kind: "go", exit: "north" } });
      expect(await picture()).toContain("Since your last look: left: Bo.");
      const target = "beacon.lamp";
      expect(await picture({ kind: "carry", act: "pickup", thingId: target })).toContain(
        "you took Lamp",
      );
      expect(await picture({ kind: "light", target })).toContain("Lamp is now lit");
      const go = (exit: string) => ({ kind: "go", exit });
      expect(await picture(go("north"))).toContain("you came from Lighthouse hall");
      await tool("play_act", { token, action: go("up") });
      const out = await tool("play_act", { token, action: { kind: "extinguish", target } });
      expect(out.look.light).toBe("dark");
      const dark = await picture(go("down"));
      expect(dark).toContain("You are in Darkness");
      expect(dark).toContain("Since your last look: you moved");
      expect(dark.split("Since your last look: ").at(-1)).toBe("you moved.");
    },
    { factory, effects: true, darkTower: true },
  );
}, 60_000);
