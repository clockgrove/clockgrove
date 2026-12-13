import { createHash } from "node:crypto";
import { join } from "node:path";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createInMemoryWorldHost, createSimulatorPackPorts, seedGenesis } from "../../src/index.js";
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
    expect(await host.talk({ actorId: "fixture.keeper", text })).toEqual({
      text: "I remember: episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood. belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500).",
    });
  expect(await host.talk({ actorId: "fixture.keeper", text: "Snacks?" })).toEqual({
    text: "I remember: belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500). episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood.",
  });
});
