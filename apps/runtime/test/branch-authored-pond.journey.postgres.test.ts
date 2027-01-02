// test-tier: 2
// test-seconds: 11.4
// test-claim: A funded pond uses installed assets and preserves physical stock accounting when
//   holders change type or retire
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringPhysicalState,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/branch-authored-pond.journey.postgres.test.ts";
const seed = {
  opId: "water",
  action: "seed",
  kind: "resource",
  entityId: { symbol: "pond" },
  quantity: 500n,
};
const stock = (state: WorldState, id: string) =>
  state.entities.find((e) => e.objectId === id)?.resource?.quantity;

it("creates the pond, binds its installed asset and transfers finite water only on the preview", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-stock");
  await withNativeWorldOwner(
    async (owner) => {
      const { cut, scope, author, common, catalog } = await authoringFixture(owner, "pond-author");
      const state = (timeline: string) => authoringPhysicalState(owner, scope, timeline);
      const original = await state(cut.manifest.parentTimelineId);
      const donor = "fixture.household-water";
      const available = stock(original, donor);
      if (available === undefined || available < 500)
        throw new Error("reference pack must contain funded water stock");
      const changeset = {
        ...common,
        changesetId: "create-pond",
        intentSummary: "Create a pond with a still image and 500 units of water.",
        requiredGrants: ["entities", "spaces", "resources", "assets"].map((name) => ({
          grant: `world.author.${name}`,
        })),
        operations: [
          seed,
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
      await withClient(owner.fixture.environment, async (runtime) => {
        const branches = authoringBranches(runtime);
        const apply = () =>
          applyBranchChangeset(runtime, branches, author, scope, changeset, catalog);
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
        const tally = "fixture.rule-tally";
        const update = (id: string, archetypeId: string) => ({
          opId: id,
          action: "update",
          target: "entity",
          id: { id },
          archetypeId,
          spaceId: { id: "fixture.zz-household-store" },
          locationId: null,
        });
        const edit = (id: string, operations: unknown[]) =>
          applyBranchChangeset(
            runtime,
            branches,
            fixtureForkAuthor(owner, id),
            scope,
            {
              ...common,
              changesetId: id,
              intentSummary: id,
              requiredGrants: [{ grant: "world.author.entities" }],
              operations,
            },
            catalog,
          );
        const priorTally = preview.entities.find((e) => e.objectId === tally)!;
        const revised = await edit("change-holder-types", [
          update(donor, "fixture.water-source-kind@1"),
          update(tally, "fixture.household-water-kind@1"),
        ]);
        expect(revised).toMatchObject({
          status: "ready",
          commands: [
            { type: "world.entity.update", receipt: { status: "committed" } },
            { type: "world.entity.update", receipt: { status: "committed" } },
          ],
        });
        const changed = await state(scope.timelineId);
        expect(stock(changed, donor)).toBe(available - 500);
        expect(changed.entities.find((e) => e.objectId === tally)).toMatchObject({
          archetypeId: "fixture.household-water-kind@1",
          resource: priorTally.resource,
          pose: priorTally.pose,
        });
        const retire = { opId: "retire", action: "remove", target: "entity", id: { id: tally } };
        const retired = await edit("retire-holder", [retire]);
        expect(retired).toMatchObject({
          status: "ready",
          commands: [{ type: "world.entity.remove", receipt: { status: "committed" } }],
        });
        expect(await edit("retire-holder", [retire])).toEqual(retired);
        expect(
          (await state(scope.timelineId)).entities.find((e) => e.objectId === tally),
        ).toMatchObject({
          lifecycle: { status: "retired" },
          resource: { kind: "water", quantity: 0 },
        });
        expect(await state(cut.manifest.parentTimelineId)).toEqual(original);
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
