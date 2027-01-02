// test-tier: 1
// test-reason: Builds and seeds the station with and without limits.
// test-seconds: 1
// test-claim: A station pack can ration tradable oxygen, and cannot ration absent stock or money.
import { expect, it } from "vitest";
import { seedGenesis } from "../src/index.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { hall } from "./scenario/harness.js";

const station = (kind?: string) =>
  hall({
    edit: ({ docs, manifest }) => {
      const policy = (docs["policies/behavior.json"] as Json).policy;
      const kinds = ["credit", "oxygen"].map((kind) => {
        const archetype = structuredClone(docs["archetypes/pond.json"] as Json);
        archetype.id = "sec." + kind + "-kind";
        archetype.components["clockgrove.resource"].state.kind = kind;
        const path = "archetypes/" + kind + ".json";
        docs[path] = archetype;
        manifest.archetypes.push({ id: archetype.id, version: 1, path });
        const id = "sec." + kind;
        const actor = "actors/" + kind + ".json";
        docs[actor] = {
          ...(docs["actors/pond.json"] as Json),
          id,
          archetype: { id: archetype.id, version: 1 },
        };
        manifest.actors.push({ id, version: 1, path: actor });
        return {
          kind,
          one: kind,
          many: kind + " units",
          mass: 1,
          splits: true,
          archetypeId: archetype.id + "@1",
        };
      });
      policy.amounts = { schemaVersion: 1, kinds };
      policy.shops = {
        schemaVersion: 1,
        money: "credit",
        listings: [],
        ...(kind && { stallLimits: [{ kind, units: 3, durationMs: 86400000 }] }),
      };
    },
  });
it("accepts optional oxygen limits and refuses unsaleable kinds", async () => {
  for (const kind of [undefined, "oxygen"]) {
    const seed = await seedGenesis(await station(kind), { sha256: sha256Hex });
    if (!seed.ok) throw new Error(JSON.stringify(seed.error));
    expect(
      seed.value.bundle.state.entities.find((row) => row.objectId === "sec.oxygen")?.resource?.kind,
    ).toBe("oxygen");
    expect(seed.value.bundle.state.limitUsage).toBeUndefined();
  }
  for (const kind of ["credit", "absent"])
    await expect(station(kind)).rejects.toThrow("policy.shops.stallLimits.0.kind");
});
