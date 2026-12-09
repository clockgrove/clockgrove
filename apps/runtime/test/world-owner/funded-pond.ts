import type { ForkResult } from "@clockgrove/application";
import type { WorldState } from "@clockgrove/domain";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect } from "vitest";
import { applyBranchChangeset } from "../../src/branch-changesets.js";
import { authoringBranches, authoringFixture, authoringPhysicalState } from "./authoring.js";
import type { NativeWorldOwner } from "./native-harness.js";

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

export async function fundedPondFixture(
  owner: NativeWorldOwner,
  name = "pond-author",
  existing?: ForkResult,
) {
  const { cut, scope, author, common, catalog } = await authoringFixture(owner, name, existing);
  const state = (timeline: string) => authoringPhysicalState(owner, scope, timeline);
  const original = await state(cut.manifest.parentTimelineId);
  const donor = "fixture.household-water";
  const available = stock(original, donor);
  if (available === undefined || available < 500)
    throw new Error("reference pack must contain funded water stock");
  const changeset = { ...common, ...fundedPondEdit() };
  const applyPond = async (runtime: PostgreSqlClient) => {
    const branches = authoringBranches(runtime);
    const apply = () => applyBranchChangeset(runtime, branches, author, scope, changeset, catalog);
    const applied = await apply();
    expect(applied).toMatchObject({
      status: "ready",
      commands: [
        "world.space.create",
        "world.entity.create",
        "world.asset-binding.create",
        "world.resource.seed",
      ].map((type) => ({ type, receipt: { status: "committed" } })),
    });
    expect(await apply()).toEqual(applied);
    const preview = await state(scope.timelineId);
    expect(preview.entities.find((e) => e.objectId === "pond-1")).toMatchObject({
      spaceId: "pond-area",
      archetypeId: "fixture.water-source-kind@1",
      pose: { frameId: "frame-grove", coordinates: [50n, 50n] },
      resource: { kind: "water", quantity: 500 },
    });
    expect(preview.assetBindings).toEqual([
      { bindingId: "binding.pond", assetId: "asset.pond-still", subjectId: "pond-1" },
    ]);
    expect(stock(preview, donor)).toBe(available - 500);
    return preview;
  };
  return {
    cut,
    scope,
    author,
    common,
    catalog,
    state,
    original,
    donor,
    available,
    changeset,
    applyPond,
  };
}
