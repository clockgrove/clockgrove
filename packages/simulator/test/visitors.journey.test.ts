import { buildWorldPack, decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";

it("seeds the keeper, pilot and lamp along the visitor route and marks the oil store private", async () => {
  const source = await buildVisitorWorldSource();
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  expect(policy.entrySpaceId).toBe("beacon.hall");
  expect(policy.spaces.map(({ id, exits }) => [id, exits])).toEqual([
    [
      "beacon.hall",
      [
        { name: "north", to: "beacon.gallery" },
        { name: "east", to: "beacon.store" },
      ],
    ],
    [
      "beacon.gallery",
      [
        { name: "south", to: "beacon.hall" },
        { name: "up", to: "beacon.tower" },
      ],
    ],
    ["beacon.tower", [{ name: "down", to: "beacon.gallery" }]],
    ["beacon.store", [{ name: "west", to: "beacon.hall" }]],
  ]);
  expect(policy.spaces.find(({ id }) => id === "beacon.store")?.denyEntry).toBe(
    "Only lighthouse staff may enter the oil store.",
  );
  const occupants = seeded.value.bundle.state.entities.map(({ objectId, spaceId }) => {
    const entity = policy.entities.find(({ id }) => id === objectId);
    return [spaceId, entity?.name, entity?.description];
  });
  expect(occupants).toEqual(
    expect.arrayContaining([
      ["beacon.hall", "Keeper", "A watchful keeper in a salt-stained coat."],
      ["beacon.gallery", "Pilot", "A harbor pilot with a folded tide table."],
      ["beacon.tower", "Lamp", "A polished lamp turns inside the lens."],
    ]),
  );
});
