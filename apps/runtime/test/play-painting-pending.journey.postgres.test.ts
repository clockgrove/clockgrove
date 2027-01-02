// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 29
// test-claim: A painting collected after its first look names the act it was asked for, only first sightings are new, and a short feed draws its strip from the notebook.

import { expect, it } from "vitest";
import { lighthouseWorld } from "./lighthouse-world.js";
import { mediaClock } from "./media-time.js";
import { art, recordedFactory } from "./recorded-factory.js";

it("keeps the comparison until the painting arrives", async () => {
  const pieces = [
    ["place", "Lighthouse hall"],
    ["way", "north"],
    ["way", "east"],
    ["person", "Keeper"],
    ["person", "Pilot"],
    ["thing", "Larder"],
  ].map(([kind, words]) => ({
    kind,
    words,
    ...(kind === "place" && {
      states: ["It is day. The light is bright."],
    }),
  }));
  const clock = mediaClock();
  const makingMedia = Promise.withResolvers<void>();
  const { factory, inputs } = recordedFactory({
    readings: [art.readings.board, JSON.stringify({ light: "daylight", pieces })],
  });
  const painter = Promise.withResolvers<void>();
  const command = factory.mediaCommand;
  let draws = 0;
  factory.mediaCommand = async (...args) => {
    if (args[0] === "paint") {
      makingMedia.resolve();
      await painter.promise;
    }
    if (args[0] === "draw") draws++;
    return command(...args);
  };
  await lighthouseWorld(
    "",
    async ({ whole: tool, answers, sql, post, live }) => {
      const { token } = await tool("play_join", { name: "Ada" });
      const look = async (turnMedia: string, action?: object) => {
        const ask = { token, turnMedia, presents: "pictures", ...(action && { action }) };
        await tool(action ? "play_act" : "play_look", ask);
        return JSON.stringify(JSON.parse(answers.at(-1)!).content.slice(1));
      };
      await look("pictures");
      const pickup = { kind: "carry", act: "pickup", thingId: "beacon.lamp" };
      clock.expireWhen(makingMedia.promise);
      expect(await look("painting", pickup)).toContain("still painting");
      expect(await look("painting")).toContain("still painting");
      painter.resolve();
      await expect
        .poll(() => sql("SELECT count(*) FROM clockgrove.media_shelf WHERE state='making'"))
        .toBe("0");
      const beforeCollection = draws;
      const collected = await look("painting");
      expect(draws).toBe(beforeCollection);
      expect(collected).toContain("Since your last look: you took Lamp.");
      const blocks = JSON.parse(collected);
      expect(blocks.filter((block: { type: string }) => block.type === "image")).toHaveLength(1);
      expect(blocks.at(-1)._meta.facts.changes).toEqual(["you took Lamp"]);
      expect(await look("painting")).toContain("Since your last look: nothing changed.");
      expect(JSON.parse(answers.at(-1)!).content.at(-1)._meta.facts.changes).toEqual([]);
      await tool("play_join", { name: "Bo" });
      expect(await look("pictures")).toContain("Bo (visitor, new)");
      expect(await look("pictures")).toContain("Bo (visitor),");

      // Cy has not looked since joining, so only the notebook holds enough moments.
      await sql(
        "INSERT INTO clockgrove.undo_lines(tenant_id,world_id,timeline_id) SELECT tenant_id,world_id,timeline_id FROM clockgrove.turn_choices LIMIT 1",
      );
      const cy = await tool("play_join", { name: "Cy" });
      for (const text of ["One.", "Two.", "Three."])
        await tool("play_act", { token, action: { kind: "say", text } });
      const scope = { version: 1, ...live.scope };
      const strip = { scope, turnMedia: "strip", presents: "pictures" };
      await post("/v1/runtime/visitors/turn", strip, cy.token);
      await expect
        .poll(() => inputs.at(-1)?.chain?.moments.slice(-3))
        .toEqual(
          ["One.", "Two.", "Three."].map((text) => ({
            caption: `Told by Ada: “${text}”`,
            speaker: "Ada",
            kind: "visitor",
          })),
        );
    },
    { clock, factory, art: true, effects: true },
  );
});
