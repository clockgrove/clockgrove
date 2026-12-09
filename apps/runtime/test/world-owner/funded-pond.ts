import type { WorldState } from "@clockgrove/domain";

export const pondSeed = {
  opId: "water",
  action: "seed",
  kind: "resource",
  entityId: { symbol: "pond" },
  quantity: 500n,
};
export const stock = (state: WorldState, id: string) =>
  state.entities.find((e) => e.objectId === id)?.resource?.quantity;

export function fundedPondEdit() {
  return {
    changesetId: "create-pond",
    intentSummary: "Create a pond with a still image and 500 units of water.",
    requiredGrants: ["entities", "spaces", "resources", "assets"].map((name) => ({
      grant: `world.author.${name}`,
    })),
    operations: [
      pondSeed,
      {
        opId: "still",
        action: "create",
        target: "asset-binding",
        id: "binding.pond",
        symbol: null,
        subjectId: { symbol: "pond" },
        assetId: "asset.pond-still",
      },
      {
        opId: "pond",
        action: "create",
        target: "entity",
        id: "pond-1",
        symbol: "pond",
        archetypeId: "fixture.water-source-kind@1",
        spaceId: { symbol: "area" },
        locationId: null,
      },
      {
        opId: "area",
        action: "create",
        target: "space",
        id: "pond-area",
        symbol: "area",
        region: {
          regionId: "pond-area",
          version: 1,
          frameId: "frame-grove",
          frameVersion: 1,
          shape: { kind: "circle", center: [50n, 50n], radius: 10n },
        },
      },
    ],
  };
}
