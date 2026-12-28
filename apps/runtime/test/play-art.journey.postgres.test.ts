// test-tier: 0
// test-seconds: 20
// test-claim: Only the requesting player gets checked living art from their own perceptions within the world budget.

import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("paints the visitor's look and only their recent perceptions through the budgeted factory", async () => {
  const fixture = JSON.parse(
    await readFile(
      new URL("../../media-desk/test/fixtures/painting/answers.json", import.meta.url),
      "utf8",
    ),
  );
  const person = (words: string) => ({ kind: "person", words });
  const thing = (words: string) => ({ kind: "thing", words });
  const panel = (caption: string, ...pieces: object[]) => ({ caption, mystery: false, pieces });
  const captions = ["One.", "Two.", "Three.", "Four.", "Five.", "Six."];
  const artReadings = [
    fixture.readings.board,
    JSON.stringify({
      light: "daylight",
      pieces: [
        { kind: "place", words: "Lighthouse hall" },
        { kind: "way", words: "north" },
        { kind: "way", words: "east" },
        person("Keeper"),
        person("Pilot"),
        thing("Lamp"),
        thing("Larder"),
      ],
    }),
    JSON.stringify({
      panels: [
        panel("Ann hit the Jar with the Spoon.", person("Ann"), thing("Jar"), thing("Spoon")),
        {
          caption: "Something happened that you didn't see.",
          mystery: true,
          pieces: "nothing",
        },
        panel("The Lid is here. It is marked.", thing("Lid")),
      ],
    }),
    JSON.stringify({
      panels: [
        ...captions.slice(1).map((caption) => panel(caption, person("Bo"))),
        panel("Bo whispers to Cy."),
      ],
    }),
  ];
  const { factory, inputs } = recordedFactory({ readings: artReadings, allowance: 188000 });
  await lighthouseWorld(
    "",
    async ({ tool, answers, last, post, live, sql }) => {
      const ada = await tool("play_join", { name: "Ada" });
      const { token } = ada;
      const content = () => (JSON.parse(answers.at(-1)!) as Body).content.slice(1);
      const image = { type: "image", mimeType: "image/png", data: expect.any(String) };
      const painting = { token, turnMedia: "painting", presents: "pictures" };
      const madeArt = async (ask: typeof painting) => {
        await tool("play_look", ask);
        if (content()[0].text.endsWith("The world took too long.")) {
          await expect
            .poll(() => sql("SELECT count(*) FROM clockgrove.world_media WHERE pending"))
            .toBe("0");
          const jobs = inputs.length;
          await tool("play_look", ask);
          expect(inputs).toHaveLength(jobs);
        }
      };
      await madeArt(painting);
      expect(content()[0].text).toContain("Picture description: Made by AI.");
      expect(content()[0].text).toContain("Ways out: north, east.");
      expect(last.carried).toEqual(image);
      expect(Buffer.from(last.carried!.data, "base64").includes("trainedAlgorithmicMedia")).toBe(
        true,
      );
      expect(last.caching).toContain("no-store");
      const di = await tool("play_join", { name: "Di" });
      const cy = await tool("play_join", { name: "Cy" });
      const bo = await tool("play_join", { name: "Bo" });
      for (const text of captions)
        await tool("play_act", { token: bo.token, action: { kind: "say", text } });
      // Both bystanders see the gesture. Only Cy hears the words.
      const whispered = await tool("play_act", {
        token: bo.token,
        action: { kind: "whisper", personId: cy.personaId, text: "Under the stairs." },
      });
      expect(whispered.outcome.status).toBe("committed");
      await tool("play_look", { token: di.token });
      const strip = { ...painting, turnMedia: "strip" };
      await madeArt(strip);
      expect(content()[0].text).toEqual(
        "Picture description: Made by AI. A comic strip of 6 panels. 1. Two. 2. Three. 3. Four. 4. Five. 5. Six. 6. Bo whispers to Cy.",
      );
      expect(last.carried).toEqual(image);
      expect(Buffer.from(last.carried!.data, "base64").includes("trainedAlgorithmicMedia")).toBe(
        true,
      );

      const delivered = last.carried;
      const jobsBeforeAct = inputs.length;
      await tool("play_act", { ...strip, action: { kind: "wait" } });
      expect(last.carried).toEqual(delivered);
      expect(inputs).toHaveLength(jobsBeforeAct);
      const scope = { version: 1, ...live.scope };
      const request = {
        scope,
        turnMedia: "strip",
        presents: "pictures",
      };
      const direct = async (who: string) => {
        const response = await post("/v1/runtime/visitors/turn", request, who);
        expect(response.headers.get("cache-control")).toContain("no-store");
        return (await response.json()) as Body;
      };
      expect(
        (
          await post(
            "/v1/runtime/visitors/turn",
            { ...request, visitor: ada.personaId, moments: captions },
            di.token,
          )
        ).status,
      ).toBe(400);
      const made = inputs.length;
      expect((await direct(token)).content[1]).toEqual(delivered);
      expect(inputs.length).toBe(made);
      // Even with the same history and Ada's id in the request, Di needs a fresh painting.
      // No recorded reading remains, so that painting cannot pass the check.
      const other = await direct(di.token);
      expect(inputs.length).toBeGreaterThan(made);
      expect(other.content).toEqual([
        { type: "text", text: expect.stringContaining("Comic strip unavailable.") },
      ]);
      for (const ask of [painting, { ...strip, token: di.token }]) {
        await tool("play_look", ask);
        expect(content()).toEqual([
          { type: "text", text: expect.stringContaining("used up its media budget") },
        ]);
      }
      expect(inputs.length).toBe(made + 1);
      await tool("play_act", { ...painting, action: { kind: "go", exit: "north" } });
      expect(content()).toEqual([{ type: "text", text: "Painting unavailable. It is dark." }]);
    },
    { factory, art: true },
  );
}, 60_000);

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
