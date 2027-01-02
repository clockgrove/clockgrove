// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 17
// test-claim: The same water, oil and grain inputs pour, spill and refuse identically in a town and its private world, including through journal replay.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  bucket,
  desk,
  elementSource,
  stool as flask,
  jug,
  lantern,
  rag as sack,
} from "../../../packages/simulator/test/fixtures/elements-game.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
import { PERSON, privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

// The facts and actions from the simulator's “water, oil and grain” elements journey.
async function visit(town: NativeWorldOwner, scope: NativeWorldOwner["scope"]) {
  const { command, post } = await privateWorld(town, scope);
  await command("visitor.join", {}, PERSON);
  const act = async (
    action: { kind: string; objectId: string; into?: string; targetId?: string },
    code?: string,
  ) => {
    const { body } = await command(
      action.kind === "pickup" ? "visitor.mobility" : "visitor.commons",
      { action },
      PERSON,
      code ? 409 : 200,
    );
    if (!code && action.kind !== "pickup") expect(JSON.stringify(body)).not.toContain("persona:");
    if (code) expect(decodeCanonicalNode(body)).toMatchObject({ value: { refusal: { code } } });
  };
  await act({ kind: "pickup", objectId: jug });
  await act({ kind: "pour", objectId: jug, into: bucket });
  await act({ kind: "pour", objectId: jug, into: bucket }, "empty");
  await act({ kind: "pour", objectId: flask }, "not-carried");
  await act({ kind: "pickup", objectId: flask });
  await act({ kind: "pour", objectId: flask, into: bucket }, "mixed");
  await act({ kind: "pour", objectId: flask, into: desk });
  await act({ kind: "pickup", objectId: sack });
  await act({ kind: "pour", objectId: sack });
  const { elements } = (await post("visitors/state", {}, PERSON)).body as {
    elements: { id: string; amount?: number; holds?: string }[];
  };
  expect(
    Object.fromEntries(
      elements
        .filter(({ id }) => [jug, bucket, flask, sack].some((key) => key === id))
        .map(({ id, amount }) => [id, amount ?? 0]),
    ),
  ).toEqual({ [jug]: 0, [bucket]: 2, [flask]: 0, [sack]: 0 });
  expect(elements.find(({ id }) => id === bucket)?.holds).toBe("water");
  const document = JSON.parse(
    await town.sql(`SELECT document FROM clockgrove.partition_states
    WHERE world_id='${scope.worldId}' AND space_id='${scope.spaceId}'`),
  );
  const { header } = decodeCanonicalNode(document) as {
    header: { state: { elements: { spilled: unknown } } };
  };
  expect(header.state.elements.spilled).toEqual([
    { spaceId: "beacon.hall", substance: "water", amount: 1 },
    { spaceId: "beacon.hall", substance: "oil", amount: 2 },
    { spaceId: "beacon.hall", substance: "grain", amount: 3 },
  ]);
  // The same pack has a lantern but no fire opt-in. Heat works, combustion does not.
  await act({ kind: "pickup", objectId: lantern });
  const hold = { kind: "hold", objectId: lantern, targetId: desk };
  await act(hold, "no-effect");
  await command("visitor.sense", { action: { kind: "light", target: lantern } }, PERSON);
  await act(hold);
  expect((await post("visitors/state", {}, PERSON)).body).toMatchObject({
    elements: expect.arrayContaining([expect.objectContaining({ id: desk, heat: "hot" })]),
  });
  await expectHistoryReplayInert({ ...town, scope });
  return elements;
}

it("pours water, oil and grain in a town and a private world", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "living-elements-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = await elementSource(
    [
      ["glass", "material", "clay"],
      ["glass", "capacity", 4],
      ["glass", "holds", "water"],
      ["glass", "amount", 3],
      ["cistern", "material", "tin"],
      ["cistern", "capacity", 2],
      ["chair", "material", "glass"],
      ["chair", "capacity", 2],
      ["chair", "holds", "oil"],
      ["chair", "amount", 2],
      ["axe-01", "material", "hemp"],
      ["axe-01", "capacity", 3],
      ["axe-01", "holds", "grain"],
      ["axe-01", "amount", 3],
      ["desk", "material", "oak"],
    ],
    {},
    { "beacon.chair": "Flask", "beacon.axe-01": "Sack" },
  );

  await writePack(directory, source);
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const { scope } = await startPrivateWorld(town, true);
    const privateReadings = await visit(town, scope);
    expect(await visit(town, town.scope)).toEqual(privateReadings);
  });
}, 60_000);
