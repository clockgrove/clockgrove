// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: Turn preferences persist independently across looks and acts for one player.
import { expect, it } from "vitest";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("remembers both switches independently and overrides them for one turn", async () => {
  const { factory } = recordedFactory({ clips: true });
  await lighthouseWorld(
    "",
    async ({ whole: tool, answers }) => {
      const { token } = await tool("play_join", {});
      const friend = await tool("play_join", {});
      const turn = async (args: Body = {}, act = false) => {
        await tool(act ? "play_act" : "play_look", { token, presents: "both", ...args });
        return (JSON.parse(answers.at(-1)!) as Body).content
          .slice(1)
          .map((part: Body) => part.type);
      };
      const set = async (change: Body, pictures: boolean, sound: boolean) => {
        expect(await tool("play_media", { token, ...change })).toMatchObject({ pictures, sound });
      };
      expect(await turn()).toEqual([]);
      await set({ pictures: true }, true, false);
      expect(await turn()).toEqual(["text", "image"]);
      expect(await turn({ token: friend.token })).toEqual([]);
      await set({ sound: true }, true, true);
      expect(await turn()).toEqual(["text", "image", "text", "audio"]);
      await set({ pictures: false }, false, true);
      expect(await turn({ turnMedia: "pictures" })).toEqual(["text", "image"]);
      expect(await turn()).toEqual(["text", "audio"]);
      expect(await turn({ action: { kind: "go", exit: "north" } }, true)).toEqual([
        "text",
        "audio",
      ]);
      await set({ sound: false }, false, false);
      expect(await turn()).toEqual([]);
    },
    { factory, hum: true },
  );
});
