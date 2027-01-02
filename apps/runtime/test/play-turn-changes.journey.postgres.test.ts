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
    async ({ whole: tool, answers, last, post, live }) => {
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
        // The picture's own words follow the words of the act.
        return JSON.parse(answers.at(-1)!).content.findLast((part: Body) => part.type === "text")
          .text;
      };
      const bo = await tool("play_join", { name: "Bo" });
      const availability = await post(
        "/v1/runtime/visitors/turn",
        {
          scope: { version: 1, ...live.scope },
          turnMedia: "available",
        },
        token,
      );
      expect(await availability.json()).toMatchObject({
        available: expect.arrayContaining(["pictures"]),
        content: [],
      });
      expect(await picture()).toContain("Since your last look: now with you: Bo.");
      const arrival = last.carried!.data;
      expect(await picture()).toContain("Since your last look: nothing changed.");
      expect(last.carried!.data).not.toBe(arrival);
      const target = "beacon.lamp";
      const carry = async (act: string) =>
        tool("play_act", { token: bo.token, action: { kind: "carry", act, thingId: target } });
      await carry("pickup");
      expect(await picture()).toContain("no longer in view: Lamp");
      await carry("drop");
      expect(await picture()).toContain("Now in view: Lamp.");
      await tool("play_act", { token: bo.token, action: { kind: "unfasten", target: "north" } });
      await tool("play_act", { token: bo.token, action: { kind: "go", exit: "north" } });
      expect(await picture()).toContain("Since your last look: left: Bo.");
      expect(await picture({ kind: "carry", act: "pickup", thingId: target })).toContain(
        "you took Lamp",
      );
      expect(await picture({ kind: "light", target })).toContain("Lamp is now lit");
      const go = (exit: string) => ({ kind: "go", exit });
      const gallery = await picture(go("north"));
      expect(gallery).toContain("you came from Lighthouse hall");
      expect(gallery).toContain("You are in Chart gallery. By the light of the Lamp.");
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
