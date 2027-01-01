// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Installed facts and a joined body govern what a sightless visitor feels after pickup.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { decodeWorldLook } from "../../../packages/client/src/index.js";
import { elementSource, rag } from "../../../packages/simulator/test/fixtures/elements-game.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { privateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("feels the weight and condition of a rag only after picking it up", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "look-contact-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = await elementSource([
    ["visitor", "senses", ["touch"]],
    ["axe-01", "mass", 12000],
    ["axe-01", "material", "hemp"],
    ["axe-01", "heat", "cold", "sealed"],
    ["axe-01", "wetness", "damp", "sealed"],
  ]);
  await writePack(
    directory,
    await editVisitorPolicy(source, (policy) => ({ ...policy, carrying: true, playerNeeds: {} })),
  );
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const { command, post } = await privateWorld(town, town.scope);
    await command("visitor.join", {});
    const look = async () => decodeWorldLook((await post("visitors/state")).body);
    const before = await look();
    expect(before.load).toBeUndefined();
    expect(before.elements).toBeUndefined();
    await command("visitor.mobility", { action: { kind: "pickup", objectId: rag } });
    const after = await look();
    expect(after.self).toEqual({ wetness: 0, warm: false, cold: false });
    expect(after.elements).toEqual([{ id: rag, wetness: "damp", heat: "cold" }]);
    expect(after.load).toEqual({
      band: "heavy",
      words:
        "You are heavily laden: you move noisily, cannot climb and cannot squeeze through a tight way.",
    });
  });
});
