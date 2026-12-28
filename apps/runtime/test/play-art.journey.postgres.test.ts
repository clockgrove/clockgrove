// test-tier: 0
// test-seconds: 20
// test-claim: Only the requesting player gets checked living art from their own perceptions within the desk budget.

import { readFile } from "node:fs/promises";
import { expect, it, onTestFinished } from "vitest";
import { closeRadioDesks, radioDesk } from "../../media-desk/test/radio-desk.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";

it("paints the visitor's look and only their recent perceptions through the budgeted desk", async () => {
  await lighthouseWorld(
    "",
    async ({ desk, tool, answers, last, post, live }) => {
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
      const art = await radioDesk({ worldKey: desk.worldKey, artReadings });
      onTestFinished(closeRadioDesks);
      desk.state.art = art.url;
      const ada = await tool("play_join", { name: "Ada" });
      const { token } = ada;
      const content = () => (JSON.parse(answers.at(-1)!) as Body).content.slice(1);
      const image = { type: "image", mimeType: "image/png", data: expect.any(String) };
      const painting = { token, turnMedia: "painting", presents: "pictures" };
      await tool("play_look", painting);
      expect(content()[0].text).toContain("Painting: Made by AI.");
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
      await tool("play_look", strip);
      expect(content()[0].text).toEqual(
        "Private comic strip: Made by AI. A comic strip of 6 panels. 1. Two. 2. Three. 3. Four. 4. Five. 5. Six. 6. Bo whispers to Cy.",
      );
      expect(last.carried).toEqual(image);
      expect(Buffer.from(last.carried!.data, "base64").includes("trainedAlgorithmicMedia")).toBe(
        true,
      );

      const delivered = last.carried;
      const scope = { version: 1, ...live.scope };
      const request = {
        scope,
        turnMedia: "strip",
        presents: "pictures",
        visitor: ada.personaId,
        moments: captions,
      };
      const direct = async (who: string) => {
        const response = await post("/v1/runtime/visitors/turn", request, who);
        expect(response.headers.get("cache-control")).toContain("no-store");
        return (await response.json()) as Body;
      };
      const made = art.calls.length;
      expect((await direct(token)).content[1]).toEqual(delivered);
      expect(art.calls.length).toBe(made);
      // Even with the same history and Ada's id in the request, Di needs a fresh painting.
      // No recorded reading remains, so that painting cannot pass the check.
      const other = await direct(di.token);
      expect(art.calls.length).toBeGreaterThan(made);
      expect(other.content).toEqual([
        { type: "text", text: expect.stringContaining("Comic strip unavailable.") },
      ]);
      const spent = await radioDesk({ worldKey: desk.worldKey, budget: 0, artReadings: [] });
      desk.state.art = spent.url;
      for (const ask of [painting, strip]) {
        await tool("play_look", ask);
        expect(content()).toEqual([
          { type: "text", text: expect.stringContaining("used up its media budget") },
        ]);
      }
      expect(spent.calls).toEqual([]);
      desk.state.art = art.url;
      await tool("play_act", { ...painting, action: { kind: "go", exit: "north" } });
      expect(content()).toEqual([{ type: "text", text: "Painting unavailable. It is dark." }]);
    },
    { art: true },
  );
}, 60_000);
