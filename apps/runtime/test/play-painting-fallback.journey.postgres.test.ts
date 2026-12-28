// test-tier: 0
// test-seconds: 20
// test-claim: A living painting that fails verification delivers a drawing in the same response.

import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("returns the drawing in the answer when the painting reader disagrees", async () => {
  const fixture = JSON.parse(
    await readFile(
      new URL("../../media-desk/test/fixtures/painting/answers.json", import.meta.url),
      "utf8",
    ),
  );
  const { factory, inputs, results } = recordedFactory({
    readings: [
      fixture.readings.board,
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
        {
          type: "text",
          text: expect.stringMatching(/^Picture description: You are in Lighthouse hall/),
        },
        { type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) },
      ]);
    },
    { factory, art: true },
  );
});
