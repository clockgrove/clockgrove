// test-tier: 0
// test-seconds: 1
// test-claim: A pack seeds living material state from its facts, with fire off until explicitly enabled.

import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { elementSource, rag } from "./fixtures/elements-game.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";

it("seeds fuel and leaves authored ignition off unless declared", async () => {
  for (const fire of [false, true]) {
    const source = await elementSource(
      [
        ["axe-01", "material", "linen"],
        ["axe-01", "heat", "burning"],
        ["tower", "sky", "rain"],
      ],
      fire ? { fire: true } : {},
    );
    const ports = { sha256: sha256Hex };
    const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(JSON.stringify(built.error));
    const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
    if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
    const state = seeded.value.bundle.state;
    expect(state.elements).toMatchObject({
      fire,
      covered: [],
      fuels: [
        { id: rag, material: "cloth" },
        { id: "beacon.chair", material: "wood" },
        { id: "beacon.desk", material: "wood" },
        { id: "beacon.glass", material: "hard" },
        { id: "beacon.hammer", material: "hard" },
      ],
      things: { [rag]: { heat: fire ? "burning" : "hot", wetness: "dry" } },
    });
  }
});
