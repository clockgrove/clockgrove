// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9.6
// test-claim: A named signed schedule changes cadence on one branch, retaining its command payload,
//   condition and cooldown before removal
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringPhysicalState,
  settleAuthoringRules,
  submitAuthoringBranchCommand,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/branch-authored-schedule.journey.postgres.test.ts";
it("edits installed and branch-created signed schedules while preserving their declarations", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+scheduled-offer");
  await withNativeWorldOwner(
    async (owner) => {
      const ctx = await authoringFixture(owner, "schedule-author");
      const { scope, cut, catalog } = ctx;
      const original = await authoringPhysicalState(owner, scope, cut.manifest.parentTimelineId);
      const rule = "fixture.daily-offer";
      const cmd = { type: "resource.transfer", version: 1 };
      const config = {
        ...catalog,
        commands: [cmd],
        commandEffects: [
          {
            ...cmd,
            emits: [{ eventType: "resource.transferred", eventVersion: 1 }],
            moves: false,
            quantities: [],
          },
        ],
      };
      await withClient(owner.fixture.environment, async (client) => {
        const port = authoringBranches(client);
        const apply = (id: string, changes: Record<string, unknown>, branch = ctx) =>
          applyBranchChangeset(
            client,
            port,
            fixtureForkAuthor(owner, id),
            branch.scope,
            {
              ...branch.common,
              changesetId: id,
              intentSummary: id,
              requiredGrants: [{ grant: "world.author.schedules" }],
              operations: [{ opId: "schedule", target: "schedule", ...changes }],
            },
            config,
          );
        const cadence = {
          everyMs: 100n,
          offsetMs: 5n,
          commandType: cmd.type,
          commandVersion: cmd.version,
        };
        const edit = { action: "update", id: { id: rule }, ...cadence };
        const receipt = await apply("reschedule-offer", edit);
        expect(receipt).toMatchObject({
          status: "ready",
          commands: [{ type: "world.schedule.update", receipt: { status: "committed" } }],
        });
        expect(await apply("reschedule-offer", edit)).toEqual(receipt);
        const advance = async (offset: bigint) => {
          const response = await submitAuthoringBranchCommand(
            owner,
            scope,
            `advance-offer-${offset}`,
            "world.advance",
            {
              schemaVersion: 1,
              targetTime: original.simulationTime + offset,
              maxInputs: 128,
              maxEvents: 128,
            },
          );
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          expect(decodeCanonicalNode(canonicalResponse(response.body))).toMatchObject({
            outcome: "committed",
          });
          await settleAuthoringRules(owner, client, ctx);
        };
        const dispositions = () =>
          owner.withSqlClient(
            async (db) =>
              (
                await db.query(
                  "SELECT disposition,reason FROM clockgrove.rule_firings WHERE timeline_id=$1 AND rule_id=$2 ORDER BY simulation_time",
                  [scope.timelineId, rule],
                )
              ).rows,
          );
        await advance(5n);
        expect(await dispositions()).toEqual([]);
        const beforeOffer = await authoringPhysicalState(owner, scope, scope.timelineId);
        await advance(105n);
        expect(await dispositions()).toEqual([{ disposition: "committed", reason: null }]);
        const updated = await authoringPhysicalState(owner, scope, scope.timelineId);
        const amount = (state: typeof original, id: string) =>
          state.entities.find((e) => e.objectId === id)!.resource!.quantity;
        for (const [id, delta] of [
          ["fixture.household-water", -1],
          ["fixture.rule-tally", 1],
        ] as const)
          expect(amount(updated, id)).toBe(amount(beforeOffer, id) + delta);
        await advance(205n);
        expect(await dispositions()).toEqual([
          { disposition: "committed", reason: null },
          { disposition: "suppressed", reason: "cooldown" },
        ]);
        // This new tick has the same occurrence number as the old +205 ms tick.
        expect(await apply("shift-offer", { ...edit, offsetMs: 6n })).toMatchObject({
          status: "ready",
        });
        await advance(206n);
        expect(await dispositions()).toEqual([
          { disposition: "committed", reason: null },
          { disposition: "suppressed", reason: "cooldown" },
          { disposition: "suppressed", reason: "cooldown" },
        ]);
        expect(await apply("remove-offer", { action: "remove", id: { id: rule } })).toMatchObject({
          status: "ready",
        });
        await advance(306n);
        expect(await dispositions()).toHaveLength(3);
        const create = {
          action: "create",
          id: "fixture.additional-offer",
          symbol: null,
          ...cadence,
          everyMs: 500n,
          offsetMs: 50n,
        };
        const created = await apply("create-offer", create);
        expect(created).toMatchObject({
          status: "ready",
          commands: [{ type: "world.schedule.create", receipt: { status: "committed" } }],
        });
        expect(await apply("create-offer", create)).toEqual(created);
        const beforeCreatedOffer = await authoringPhysicalState(owner, scope, scope.timelineId);
        await advance(550n);
        expect(
          await owner.withSqlClient(
            async (db) =>
              (
                await db.query(
                  "SELECT disposition,reason FROM clockgrove.rule_firings WHERE timeline_id=$1 AND rule_id=$2 ORDER BY simulation_time",
                  [scope.timelineId, create.id],
                )
              ).rows,
          ),
        ).toEqual([{ disposition: "committed", reason: null }]);
        const afterCreatedOffer = await authoringPhysicalState(owner, scope, scope.timelineId);
        expect(amount(afterCreatedOffer, "fixture.household-water")).toBe(
          amount(beforeCreatedOffer, "fixture.household-water") - 1,
        );
        expect(amount(afterCreatedOffer, "fixture.rule-tally")).toBe(
          amount(beforeCreatedOffer, "fixture.rule-tally") + 1,
        );
        const createdFirings = () =>
          owner.withSqlClient(
            async (db) =>
              (
                await db.query(
                  "SELECT simulation_time::text,disposition,reason FROM clockgrove.rule_firings WHERE timeline_id=$1 AND rule_id=$2 ORDER BY simulation_time",
                  [scope.timelineId, create.id],
                )
              ).rows,
          );
        expect(
          await apply("retime-created-offer", {
            action: "update",
            id: { id: create.id },
            ...cadence,
            everyMs: 200n,
            offsetMs: 51n,
          }),
        ).toMatchObject({
          status: "ready",
          commands: [{ type: "world.schedule.update", receipt: { status: "committed" } }],
        });
        await advance(650n);
        expect(await createdFirings()).toEqual([
          {
            simulation_time: String(original.simulationTime + 550n),
            disposition: "committed",
            reason: null,
          },
        ]);
        await advance(651n);
        expect(await createdFirings()).toEqual([
          {
            simulation_time: String(original.simulationTime + 550n),
            disposition: "committed",
            reason: null,
          },
          {
            simulation_time: String(original.simulationTime + 651n),
            disposition: "suppressed",
            reason: "cooldown",
          },
        ]);
        expect(
          await apply("remove-created-offer", { action: "remove", id: { id: create.id } }),
        ).toMatchObject({
          status: "ready",
          commands: [{ type: "world.schedule.remove", receipt: { status: "committed" } }],
        });
        await advance(1051n);
        expect(await createdFirings()).toEqual([
          {
            simulation_time: String(original.simulationTime + 550n),
            disposition: "committed",
            reason: null,
          },
          {
            simulation_time: String(original.simulationTime + 651n),
            disposition: "suppressed",
            reason: "cooldown",
          },
        ]);
        expect(await apply("offer-after-removal", edit)).toMatchObject({ status: "apply_failed" });
        const duplicateBranch = await authoringFixture(owner, "duplicate-schedule-author");
        expect(await apply("create-duplicate-offer", create, duplicateBranch)).toMatchObject({
          status: "ready",
        });
        expect(await apply("duplicate-offer", create, duplicateBranch)).toMatchObject({
          status: "apply_failed",
          commands: [
            {
              type: "world.schedule.create",
              receipt: { status: "rejected", canonicalEventIds: [] },
            },
          ],
        });
        expect(await authoringPhysicalState(owner, scope, cut.manifest.parentTimelineId)).toEqual(
          original,
        );
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
