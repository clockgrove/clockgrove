// test-tier: 0
// test-seconds: 20
// test-claim: A living painting that fails verification delivers a drawing in the same response.

import { expect, it } from "vitest";
import { lighthouseWorld } from "./lighthouse-world.js";
import { art, recordedFactory } from "./recorded-factory.js";

it("returns the drawing in the answer when the painting reader disagrees", async () => {
  const { factory, inputs, results } = recordedFactory({
    readings: [
      art.readings.board,
      JSON.stringify({ light: "daylight", pieces: [{ kind: "place", words: "Wrong room" }] }),
    ],
  });
  await lighthouseWorld(
    "",
    async ({ tool, answers }) => {
      const { token } = await tool("play_join", {});
      await tool("play_look", { token, turnMedia: "painting", presents: "pictures" });
      expect(inputs).toHaveLength(1);
      expect(results[0]!.spentMicrousd).toBeGreaterThan(0);
      expect(JSON.parse(answers.at(-1)!).content.slice(1)).toEqual([
        { type: "text", text: "Painting unavailable. The world couldn't verify the result." },
        {
          type: "text",
          text: expect.stringMatching(/^Picture description: You are in Lighthouse hall/),
        },
        { type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) },
      ]);
      await tool("play_look", { token, turnMedia: "painting", presents: "pictures" });
      expect(inputs).toHaveLength(2);
      expect(inputs[1]?.making).toBeDefined();
      expect(JSON.parse(answers.at(-1)!).content[1].text).toContain("unavailable");
    },
    { factory, art: true },
  );
});
