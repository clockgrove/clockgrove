// test-tier: 0
// test-seconds: 1
// test-claim: Genesis preserves pack water drivers and starting depths even without material facts.

import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

it("seeds the sluice and the rain gauge from the visitor pack", async () => {
  const ports = { sha256: sha256Hex };
  const gauge = { levels: ["Dry.", "Ankle deep.", "Overhead."], deepAt: 2, every: 2 };
  const source = await lighthouseSource((policy) => ({
    ...policy,
    fastenings: [
      {
        id: "chain",
        kind: "chain",
        on: { entityId: "beacon.chair" },
        to: "beacon.desk",
        withstands: 50,
      },
      {
        id: "sluice",
        kind: "latch",
        on: { spaceId: "beacon.hall", exit: "north" },
        withstands: 5,
        fastened: false,
      },
    ],
    waters: [
      {
        ...gauge,
        spaceId: "beacon.hall",
        driver: { fasteningId: "sluice" },
        level: 0,
        closes: [{ exit: "north", above: 1 }],
      },
      { ...gauge, spaceId: "beacon.tower", driver: "rain", level: 2 },
    ],
  }));
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  expect(seeded.value.bundle.state.elements).toMatchObject({
    ties: [{ id: "chain", objectId: "beacon.chair", to: "beacon.desk", fastened: true }],
    water: [["beacon.tower", "deep"]],
    waters: [
      {
        ...gauge,
        level: 0,
        phase: 0,
        driver: { fasteningId: "sluice", fastened: false },
        closes: [{ exit: "north", above: 1 }],
      },
      { level: 2, driver: "rain" },
    ],
  });
});
