// test-tier: 2
// test-seconds: 13.4
// test-claim: Authored components change branch Talk, enable ordinary stock transfer and
//   containment, and preserve grants, live state and finite stock
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { interactionsOf } from "../src/interactions.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringPhysicalState,
  enablePreviewInspection,
  submitAuthoringBranchCommand,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor, forkFixtureWorld } from "./world-owner/fork.js";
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
      await enablePreviewInspection(owner);
      const { common, catalog, cut, scope } = await authoringFixture(owner, "component-author");
      const removed = await authoringFixture(owner, "component-removal");
      const control = await forkFixtureWorld(owner, "component-control");
      const retired = await authoringFixture(owner, "entity-retirement");
      const retirementControl = await forkFixtureWorld(owner, "retirement-control");
      await withClient(owner.fixture.environment, async (db) => {
        expect(
          await applyBranchChangeset(
            db,
            authoringBranches(db),
            retired.author,
            retired.scope,
            {
              ...retired.common,
              changesetId: "retire-herb",
              intentSummary: "Remove an unoccupied plant.",
              requiredGrants: [{ grant: "world.author.entities" }],
              operations: [
                { opId: "remove", target: "entity", action: "remove", id: { id: "fixture.herb" } },
              ],
            },
            retired.catalog,
          ),
        ).toMatchObject({ status: "ready" });
      });
      const retirementPair = {
        version: 1,
        ...owner.scope,
        changesetId: "retire-herb",
        controlTimelineId: retirementControl.branchTimelineId,
        previewTimelineId: retired.cut.branchTimelineId,
        through: retired.cut.manifest.forkSimulationTime,
      };
      const retirement = await owner.request("/v1/runtime/previews/fast-forward", {
        ...retirementPair,
        runId: "retired-entity",
        maxSpanMs: "1",
        maxInputs: 1024,
        maxEvents: 4096,
      });
      expect(retirement.status, JSON.stringify({ retirement, logs: owner.logs() })).toBe(200);
      const retirementCommands = retirement.body as {
        control: { commandId: string };
        preview: { commandId: string };
      };
      const retiredDiff = await owner.request("/v1/runtime/previews/compare", {
        ...retirementPair,
        section: "physical-diff",
        controlCommandId: retirementCommands.control.commandId,
        previewCommandId: retirementCommands.preview.commandId,
      });
      expect(retiredDiff, JSON.stringify(retiredDiff)).toMatchObject({
        status: 200,
        body: {
          status: "changed",
          rows: expect.arrayContaining([
            {
              kind: "entity",
              id: "fixture.herb",
              change: "removed",
              control: expect.any(Object),
              preview: null,
            },
          ]),
        },
      });
      await withClient(owner.fixture.environment, async (db) => {
        expect(
          await applyBranchChangeset(
            db,
            authoringBranches(db),
            removed.author,
            removed.scope,
            {
              ...removed.common,
              changesetId: "remove-keeper-voice",
              intentSummary: "Remove keeper conversation mode.",
              requiredGrants: [{ grant: "world.author.entities" }],
              operations: [
                {
                  opId: "remove",
                  target: "component",
                  action: "remove",
                  id: { id: "fixture.keeper/clockgrove.conversation-mode@1" },
                },
              ],
            },
            removed.catalog,
          ),
        ).toMatchObject({ status: "ready" });
      });
      const pair = {
        version: 1,
        ...owner.scope,
        changesetId: "remove-keeper-voice",
        controlTimelineId: control.branchTimelineId,
        previewTimelineId: removed.cut.branchTimelineId,
        through: removed.cut.manifest.forkSimulationTime,
      };
      const advanced = await owner.request("/v1/runtime/previews/fast-forward", {
        ...pair,
        runId: "removed-voice",
        maxSpanMs: "1",
        maxInputs: 1024,
        maxEvents: 4096,
      });
      expect(advanced.status, JSON.stringify(advanced)).toBe(200);
      const commands = advanced.body as {
        control: { commandId: string };
        preview: { commandId: string };
      };
      const diff = await owner.request("/v1/runtime/previews/compare", {
        ...pair,
        section: "physical-diff",
        controlCommandId: commands.control.commandId,
        previewCommandId: commands.preview.commandId,
      });
      expect(diff, JSON.stringify(diff)).toMatchObject({
        status: 200,
        body: {
          status: "changed",
          rows: expect.arrayContaining([
            {
              kind: "component",
              id: JSON.stringify(["fixture.keeper", "conversation-mode"]),
              change: "removed",
              control: {
                object: "fixture.keeper",
                type: "conversation-mode",
                definition: expect.stringMatching(/^[a-f0-9]{64}$/u),
              },
              preview: null,
            },
          ]),
        },
      });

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
        for (const talk of [true, false]) {
          expect((await observe(talk)).find((c) => c.entityId === herb)).toEqual({
            entityId: herb,
            mode: "canonical",
            actions: [
              { kind: "inspect", availability: "enabled" },
              { kind: "history", availability: "enabled" },
              { kind: "why", availability: "enabled" },
            ],
          });
        }
        const id = { id: `${keeper}/${type}@1` };
        expect(
          await apply("change-keeper-voice", {
            action: "update",
            id,
            ...voice(keeper, "interpreted"),
          }),
        ).toMatchObject({ status: "ready" });
        expect((await observe(true)).find((c) => c.entityId === keeper)).toMatchObject({
          mode: "interpreted",
          actions: expect.arrayContaining([{ kind: "talk", availability: "enabled" }]),
        });
        expect((await observe(false)).find((c) => c.entityId === keeper)?.actions).toContainEqual({
          kind: "talk",
          availability: "disabled",
          reason: "conversation_not_permitted",
        });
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
