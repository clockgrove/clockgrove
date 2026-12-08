import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { interactionsOf } from "../src/interactions.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringPhysicalState,
  submitAuthoringBranchCommand,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/branch-authored-components.journey.postgres.test.ts";
it("changes the interaction policy of a branch by editing installed conversation components", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+containers");
  await withNativeWorldOwner(
    async (owner) => {
      const { common, catalog, cut, scope } = await authoringFixture(owner, "component-author");
      const state = (timelineId: string) => authoringPhysicalState(owner, scope, timelineId);
      const original = await state(cut.manifest.parentTimelineId);
      const herb = "fixture.herb",
        keeper = "fixture.keeper",
        type = "clockgrove.conversation-mode";
      const instances = new Set([herb, keeper]);
      const observe = async (talk: boolean) =>
        interactionsOf(await state(scope.timelineId), instances, { talk, influence: false });
      await withClient(owner.fixture.environment, async (client) => {
        const branches = authoringBranches(client);
        const apply = (id: string, ...ops: Record<string, unknown>[]) =>
          applyBranchChangeset(
            client,
            branches,
            fixtureForkAuthor(owner, id),
            scope,
            {
              ...common,
              changesetId: id,
              intentSummary: id,
              requiredGrants: [{ grant: "world.author.entities" }],
              operations: ops.map((fields, i) => ({
                opId: `component-${i}`,
                target: "component",
                ...fields,
              })),
            },
            catalog,
          );
        const voice = (entity: string, mode: string) => ({
          entityId: { id: entity },
          componentType: type,
          componentVersion: 1,
          value: { mode },
        });
        const create = {
          action: "create",
          id: "herb-voice",
          symbol: null,
          ...voice(herb, "canonical"),
        };
        const created = await apply("give-herb-voice", create);
        expect(created).toMatchObject({
          status: "ready",
          commands: [{ type: "world.component.create", receipt: { status: "committed" } }],
        });
        expect(await apply("give-herb-voice", create)).toEqual(created);
        expect((await observe(true)).find((c) => c.entityId === herb)).toMatchObject({
          mode: "canonical",
          actions: expect.arrayContaining([{ kind: "talk", availability: "enabled" }]),
        });
        expect((await observe(false)).find((c) => c.entityId === herb)?.actions).toContainEqual({
          kind: "talk",
          availability: "disabled",
          reason: "conversation_not_permitted",
        });
        const id = { id: `${keeper}/${type}@1` };
        expect(
          await apply("change-keeper-voice", {
            action: "update",
            id,
            ...voice(keeper, "interpreted"),
          }),
        ).toMatchObject({ status: "ready" });
        expect((await observe(true)).find((c) => c.entityId === keeper)?.mode).toBe("interpreted");
        expect(await apply("remove-keeper-voice", { action: "remove", id })).toMatchObject({
          status: "ready",
        });
        expect(
          (await observe(true)).find((c) => c.entityId === keeper)?.actions.map((a) => a.kind),
        ).not.toContain("talk");
        const sky = "fixture.sky",
          donor = "fixture.household-water";
        const resource = "clockgrove.resource",
          container = "clockgrove.containment";
        const createComponent = (
          id: string,
          entity: string,
          componentType: string,
          value: Record<string, unknown>,
        ) => ({
          action: "create",
          id,
          symbol: null,
          entityId: { id: entity },
          componentType,
          componentVersion: 1,
          value,
        });
        const storage = [
          createComponent("sky-water", sky, resource, { kind: "water", quantity: 0 }),
          createComponent("sky-case", sky, container, { kind: "object", capacity: 1 }),
          createComponent("herb-case", herb, container, { kind: "object", capacity: 2 }),
        ];
        const admitted = await apply("install-storage", ...storage);
        expect(admitted).toMatchObject({ status: "ready" });
        for (const [key, command, body] of [
          [
            "fill",
            "resource.transfer",
            { fromObjectId: donor, toObjectId: sky, kind: "water", quantity: 3 },
          ],
          ["pack", "containment.put", { objectId: sky, containerId: herb }],
        ] as const) {
          const reply = await submitAuthoringBranchCommand(owner, scope, key, command, {
            schemaVersion: 1,
            ...body,
          });
          expect(reply.status, JSON.stringify(reply.body)).toBe(200);
        }
        expect(await apply("install-storage", ...storage)).toEqual(admitted);
        const substances = (await state(scope.timelineId)).entities;
        expect(substances.find((e) => e.objectId === sky)).toMatchObject({
          resource: { kind: "water", quantity: 3 },
          containment: { containerId: herb },
        });
        expect(substances.find((e) => e.objectId === donor)?.resource?.quantity).toBe(
          original.entities.find((e) => e.objectId === donor)!.resource!.quantity - 3,
        );
        const discarded = await apply("remove-filled-holder", {
          action: "remove",
          id: { id: `${donor}/${resource}@1` },
        });
        expect(discarded).toMatchObject({
          status: "apply_failed",
          commands: [{ type: "world.component.remove", receipt: { status: "rejected" } }],
        });
        expect((await state(scope.timelineId)).entities).toEqual(substances);
        expect(await state(cut.manifest.parentTimelineId)).toEqual(original);
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
