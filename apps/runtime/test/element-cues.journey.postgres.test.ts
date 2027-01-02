// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A living visitor sees and hears the fire in a flooded hall, but cannot smell without that sense.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { elementSource } from "../../../packages/simulator/test/fixtures/elements-game.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("shows only the cues the joined visitor can sense in a flooded hall", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "element-cues-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writePack(
    directory,
    await elementSource(
      [
        ["desk", "material", "oak"],
        ["desk", "heat", "burning", "sealed"],
        ["hall", "water", "shallow"],
        ["visitor", "senses", ["sight", "hearing", "touch"]],
      ],
      { fire: true },
    ),
  );
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const { command, post } = await startPrivateWorld(town);
    await command("visitor.join", {}, PERSON);
    const arrival = {
      items: [{ text: "Flames cast a flickering light. You hear fire crackling." }],
    };
    for (const pass of ["initial", "kept"]) {
      const { body } = await post("visitors/state", {}, PERSON);
      expect(body, pass).toMatchObject({ news: arrival });
      expect((body as { elementCues: string[] }).elementCues, pass).toEqual([
        "firelight",
        "crackling",
        "floodwater",
        "splashing",
      ]);
    }
    expect((await post("visitors/state", { consume: true }, PERSON)).body).toMatchObject({
      news: arrival,
    });
    expect((await post("visitors/state", {}, PERSON)).body).toMatchObject({ news: { items: [] } });
  });
});
