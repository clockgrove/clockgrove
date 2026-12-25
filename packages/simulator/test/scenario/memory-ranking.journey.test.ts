import { createHash } from "node:crypto";
import { join } from "node:path";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createInMemoryWorldHost,
  createSimulatorPackPorts,
  previewSeedProjection,
  seedGenesis,
} from "../../src/index.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";

const ports = {
  sha256: async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
};

it("ranks inflected scripted Talk memories by runtime term frequency before identity", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const policy = pack.source.manifest.policies.find(
    (entry: { id: string }) => entry.id === "fixture.disclosure",
  );
  const disclosure = decodeResource(pack.source.resources[policy.path]!, policy.path) as {
    actors: { withhold: unknown[] }[];
  };
  for (const actor of disclosure.actors) actor.withhold = [];
  const bytes = encodeResource(disclosure);
  pack.source.resources[policy.path] = bytes;
  policy.sha256 = await ports.sha256(bytes);
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error("fixture must build");
  const input = { artifact: built.value.artifact, source: pack.source };
  const seeded = await seedGenesis(input, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const host = await createInMemoryWorldHost({ ...input, genesis: seeded.value.bundle }, ports);
  const file = pack.scenarios.find((entry) => entry.name === "memory-answers")!;
  const document = decodeResource(file.bytes, file.name) as { steps: unknown[] };
  for (const step of document.steps.slice(0, 2)) await host.step(step);
  for (const text of ["Fixture?", "Fixtures?"])
    expect(await host.talk({ actorId: "fixture.keeper", text })).toMatchObject({
      text: "I remember: episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood (I saw it); belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500) (I saw it).",
    });
  expect(await host.talk({ actorId: "fixture.keeper", text: "Snacks?" })).toMatchObject({
    text: "I remember: belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500) (I saw it); episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood (I saw it).",
  });
});

it("preserves PostgreSQL alphanumeric lexemes in direct Talk", async () => {
  for (const [snack, query, inflectedMatches] of [
    ["fixture.snack1", "Snack1", false],
    ["fixture.5e1", "5e1", true],
    ["fixture.5e1s", "5e1", true],
    ["fixture.5e1s6e2", "5e1", true],
    ["fixture.5e1e2", "e2", false],
    [`fixture.${"0".repeat(240)}`, "0".repeat(240), false],
  ] as const) {
    const host = await memoryHost("fixture.keeper", snack);
    await host.step({
      kind: "command",
      key: "meal",
      type: "resource.consume",
      version: 1,
      payload: { consumerId: "fixture.keeper", objectId: snack, kind: "food", quantity: 1 },
    });
    const answer = `I remember: episode resource.consumed fixture.keeper ${snack} in fixture.neighborhood (I saw it).`;
    expect(await host.talk({ actorId: "fixture.keeper", text: `${query}s?` })).toMatchObject({
      text: inflectedMatches ? answer : "I don't know.",
    });
    expect(await host.talk({ actorId: "fixture.keeper", text: `${query}?` })).toMatchObject({
      text: answer,
    });
    expect(
      await host.talk({ actorId: "fixture.keeper", text: `${"0".repeat(900)}?` }),
    ).toMatchObject({
      text: "I don't know.",
    });
  }
});

it("admits direct Talk memories within the runtime context budget", async () => {
  const keeper = `fixture.keeper${"a".repeat(240)}`;
  const snack = `fixture.snack1${"a".repeat(240)}`;
  const space = `fixture.neighborhood${"a".repeat(236)}`;
  const host = await memoryHost(keeper, snack, space);
  for (let index = 0; index < 20; index++)
    await host.step({
      kind: "command",
      key: `meal-${index}`,
      type: "resource.consume",
      version: 1,
      payload: { consumerId: keeper, objectId: snack, kind: "food", quantity: 1 },
    });
  const episode = `episode resource.consumed ${keeper} ${snack} in ${space} (I saw it)`;
  expect(await host.talk({ actorId: keeper, text: "Consumed?" })).toMatchObject({
    text: `I remember: ${Array(15).fill(episode).join("; ")}.`,
  });
});

async function memoryHost(keeper: string, snack: string, space = "fixture.neighborhood") {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const replacements = [
    ["fixture.keeper", keeper],
    ["fixture.snack-dish", snack],
    ["fixture.neighborhood", space],
  ] as const;
  const replace = (text: string) =>
    replacements.reduce(
      (current, [from, to]) => current.replaceAll(JSON.stringify(from), JSON.stringify(to)),
      text,
    );
  pack.source.manifest = JSON.parse(replace(JSON.stringify(pack.source.manifest)));
  for (const [path, bytes] of Object.entries(pack.source.resources)) {
    const document = decodeResource(
      new TextEncoder().encode(replace(new TextDecoder().decode(bytes))),
      path,
    );
    if (path === "archetypes/food-source.json")
      (document as { components: Record<string, { state: { quantity: number } }> }).components[
        "clockgrove.resource"
      ]!.state.quantity = 100;
    if (path === "policies/disclosure.json")
      for (const actor of (document as { actors: { withhold: unknown[] }[] }).actors)
        actor.withhold = [];
    pack.source.resources[path] = encodeResource(document);
  }
  for (const field of [
    "actors",
    "archetypes",
    "spaces",
    "traits",
    "policies",
    "cognitiveSeeds",
    "rules",
  ])
    for (const entry of pack.source.manifest[field])
      entry.sha256 = await ports.sha256(pack.source.resources[entry.path]!);
  const preview = await previewSeedProjection(pack.source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  pack.source.manifest.expectedSeedProjectionHash = preview.value.actual;
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const input = { artifact: built.value.artifact, source: pack.source };
  const seeded = await seedGenesis(input, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const document = decodeResource(
    pack.scenarios.find((entry) => entry.name === "memory-answers")!.bytes,
    "scenario",
  ) as object;
  return createInMemoryWorldHost(
    { ...input, genesis: seeded.value.bundle, scenario: { ...document, learning: "off" } },
    ports,
  );
}
