// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A living painting that fails verification delivers a drawing with its AI disclosure in the same response.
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
  const sign = "pieces/sign-hall.svg";
  const files: Record<string, string> = factory.mediaFactory.files;
  const svg = Buffer.from(files[sign]!, "base64").toString();
  const mark = `<metadata><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:art="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
      art:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/>
    </rdf:RDF></metadata>`;
  files[sign] = Buffer.from(svg.replace("</svg>", mark + "</svg>")).toString("base64");
  await lighthouseWorld(
    "",
    async ({ tool, answers, sql }) => {
      const { token } = await tool("play_join", {});
      await tool("play_look", { token, turnMedia: "painting", presents: "pictures" });
      expect(inputs).toHaveLength(1);
      if (JSON.parse(answers.at(-1)!).content[1].text.includes("still painting")) {
        await expect.poll(() => sql("SELECT state FROM clockgrove.media_shelf")).toBe("failed");
        await tool("play_look", { token, turnMedia: "painting", presents: "pictures" });
        expect(inputs.map((job) => !!job.making)).toEqual([true, false]);
      }
      expect(results[0]!.spentMicrousd).toBeGreaterThan(0);
      expect(JSON.parse(answers.at(-1)!).content.slice(1)).toEqual([
        {
          type: "text",
          _meta: { reason: "check-failed" },
          text: "Painting unavailable. The world couldn't verify the result.",
        },
        {
          type: "text",
          _meta: { alt: expect.stringMatching(/^You are in Lighthouse hall/) },
          text: expect.stringMatching(/^Picture description: You are in Lighthouse hall/),
        },
        {
          type: "image",
          mimeType: "image/png",
          data: expect.stringMatching(/^iVBOR/),
          _meta: { madeBy: "ai", digitalSourceType: "compositeWithTrainedAlgorithmicMedia" },
        },
      ]);
      await tool("play_look", { token, turnMedia: "painting", presents: "pictures" });
      expect(inputs.filter((job) => job.making)).toHaveLength(2);
      expect(inputs.at(-1)?.making).toBeDefined();
    },
    { holdMediaTime: true, factory, art: true },
  );
});
