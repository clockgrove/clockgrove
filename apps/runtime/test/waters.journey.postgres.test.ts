// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A joined visitor gets the hall's current water mark and words, without the tower's dry reading.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("reports the sensed mark in words and data on a living visitor look", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "waters-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const gauge = {
    levels: ["Dry floor.", "Water covers your boots.", "The stair is under water."],
    deepAt: 2,
    every: 1,
  };
  await writePack(
    directory,
    await lighthouseSource((policy) => ({
      ...policy,
      waters: [
        { ...gauge, spaceId: "beacon.hall", level: 1, driver: "rise" },
        { ...gauge, spaceId: "beacon.tower", level: 0, driver: "fall" },
      ],
    })),
  );
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const { command, post } = await startPrivateWorld(town);
    await command("visitor.join", {}, PERSON);
    const { body } = await post("visitors/state", {}, PERSON);
    expect(body).toMatchObject({
      waterLevels: [{ level: 1, description: "Water covers your boots." }],
    });
  });
});
