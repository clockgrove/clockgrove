import {
  pairedPreviewFence,
  previewStepCommandId,
  TRUSTED_COMMAND_ISSUED_AT,
} from "@clockgrove/application";
import { decodeOpaqueId, decodePairedPreviewAdvance } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { settlePreviewRun } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { PostgreSqlCommandOwner, worldAuthorization } from "../src/world-commands.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  enablePreviewInspection,
} from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-rule-diff.journey.postgres.test.ts";
it("compares an authored scheduled rule to the unchanged sibling at the completed horizon", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const openingTime = owner.world.birth.state.simulationTime + 1000n;
      const rainTime = openingTime + 5n;
      expect(
        (
          await owner.submit(
            advanceCommand(owner.world, "quiet-opening", openingTime, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          )
        ).status,
      ).toBe(200);
      await owner.request("/scene/rule-passes?" + new URLSearchParams(owner.scope), null);
      await owner.request("/scene/perception-passes?" + new URLSearchParams(owner.scope), null);
      const fixture = await authoringFixture(owner, "rule-compare");
      const { cut } = fixture;
      const control = await forkFixtureWorld(owner, "rule-compare-control");
      const id = "fixture.periodic-rain";
      const weather = { type: "world.weather.set", version: 2 };
      const rule = {
        schemaVersion: 1,
        id,
        version: 1,
        trigger: { kind: "schedule", everyMs: 86_400_000n, offsetMs: rainTime % 86_400_000n },
        condition: null,
        bindings: [],
        budget: { cooldownMs: 0n, maxDepth: 2, maxFanout: 1 },
        intents: [
          {
            commandType: weather.type,
            commandVersion: weather.version,
            payload: { rainIntensity: { op: "literal", type: "integer", value: 8600n } },
          },
        ],
      };
      const changesetId = "periodic-rain";
      const applyRule = (
        ctx: Awaited<ReturnType<typeof authoringFixture>>,
        change: string,
        definition = rule,
      ) =>
        withClient(owner.fixture.environment, (db) =>
          applyBranchChangeset(
            db,
            authoringBranches(db),
            ctx.author,
            ctx.scope,
            {
              ...ctx.common,
              changesetId: change,
              intentSummary: "Declare periodic rain.",
              requiredGrants: [{ grant: "world.author.rules" }],
              operations: [
                {
                  opId: "periodic",
                  action: "create",
                  target: "rule",
                  id,
                  symbol: null,
                  rule: definition,
                },
              ],
            },
            {
              ...ctx.catalog,
              commands: [weather],
              commandEffects: [
                {
                  ...weather,
                  emits: [{ eventType: "weather.changed", eventVersion: 2 }],
                  moves: false,
                  quantities: [],
                },
              ],
            },
          ),
        );
      const ready = await applyRule(fixture, changesetId);
      expect(ready, JSON.stringify(ready)).toMatchObject({
        status: "ready",
        commands: [{ type: "world.rule.put", receipt: { status: "committed" } }],
      });
      const pair = {
        version: 1,
        ...owner.scope,
        changesetId,
        controlTimelineId: control.branchTimelineId,
        previewTimelineId: cut.branchTimelineId,
        through: String(rainTime),
      };
      const run = await owner.request("/v1/runtime/previews/fast-forward", {
        ...pair,
        through: undefined,
        target: "next_material_event",
        runId: "registry",
        maxInputs: 1024,
        maxEvents: 4096,
        maxSpanMs: "6",
      });
      expect(run, JSON.stringify({ run, logs: owner.logs() })).toMatchObject({
        status: 200,
        body: { stop: "material_event", through: pair.through },
      });
      expect(
        await owner.request("/v1/runtime/previews/fast-forward", {
          ...pair,
          through: undefined,
          target: "next_material_event",
          runId: "registry",
          maxInputs: 1024,
          maxEvents: 4096,
          maxSpanMs: "6",
        }),
      ).toEqual(run);
      const continuous = await authoringFixture(owner, "continuous-rule");
      const continuousControl = await forkFixtureWorld(owner, "continuous-rule-control");
      await applyRule(continuous, "continuous-rule");
      const continuousRun = await owner.request("/v1/runtime/previews/fast-forward", {
        ...pair,
        changesetId: "continuous-rule",
        previewTimelineId: continuous.cut.branchTimelineId,
        controlTimelineId: continuousControl.branchTimelineId,
        through: String(rainTime + 1n),
        runId: "continuous-rule",
        maxInputs: 1024,
        maxEvents: 4096,
      });
      expect(continuousRun, JSON.stringify(continuousRun)).toMatchObject({
        status: 200,
        body: { through: String(rainTime + 1n), stop: "horizon" },
      });
      for (const timeline of [cut.branchTimelineId, continuous.cut.branchTimelineId]) {
        expect(
          await owner.sql(
            `SELECT simulation_time::text FROM clockgrove.events WHERE timeline_id='${timeline}' AND event_type='weather.changed' ORDER BY partition_sequence LIMIT 1`,
          ),
        ).toBe(String(rainTime));
      }
      const overflow = await authoringFixture(owner, "overflow-rules");
      const overflowControl = await forkFixtureWorld(owner, "overflow-control");
      await applyRule(overflow, "overflow", {
        ...rule,
        budget: { ...rule.budget, maxFanout: 12 },
        intents: Array.from({ length: 12 }, (_, i) => ({
          ...rule.intents[0]!,
          payload: { rainIntensity: { op: "literal", type: "integer", value: BigInt(i + 1) } },
        })),
      });
      const overflowInput = {
        ...pair,
        changesetId: "overflow",
        previewTimelineId: overflow.cut.branchTimelineId,
        controlTimelineId: overflowControl.branchTimelineId,
        through: String(rainTime + 1n),
        runId: "event-cap",
        maxInputs: 1024,
        maxEvents: 8,
        maxSpanMs: "6",
      };
      const bounded = await owner.request("/v1/runtime/previews/fast-forward", overflowInput);
      expect(bounded, JSON.stringify(bounded)).toMatchObject({
        status: 200,
        body: { stop: "kernel_budget", preview: { stop: "kernel_budget", eventCount: 0 } },
      });
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.events WHERE timeline_id='${overflow.cut.branchTimelineId}' AND event_type='weather.changed'`,
        ),
      ).toBe("0");
      expect(await owner.request("/v1/runtime/previews/fast-forward", overflowInput)).toEqual(
        bounded,
      );
      // Reproduce a lost post-commit notification: commit the physical receipts through the
      // ordinary owner without a notifier, then refuse sealing until durable coverage recovers.
      const recovery = await authoringFixture(owner, "uncovered-rules");
      const recoveryControl = await forkFixtureWorld(owner, "uncovered-control");
      await applyRule(recovery, "recover-rules");
      const recoveryDeclaration = {
        ...pair,
        changesetId: "recover-rules",
        previewTimelineId: recovery.cut.branchTimelineId,
        controlTimelineId: recoveryControl.branchTimelineId,
        through: String(rainTime + 1n),
        runId: "recover-coverage",
        maxInputs: 1024,
        maxEvents: 4096,
        maxSpanMs: "6",
      };
      expect(
        (
          await owner.request("/v1/runtime/previews/fast-forward", {
            ...recoveryDeclaration,
            action: "prepare",
          })
        ).status,
      ).toBe(200);
      const recoveryInput = decodePairedPreviewAdvance(recoveryDeclaration);
      const fence = pairedPreviewFence(recoveryInput, recovery.author.principalId);
      await withClient(owner.fixture.environment, async (db) => {
        const commander = new PostgreSqlCommandOwner(db);
        for (const timelineId of [
          recoveryControl.branchTimelineId,
          recovery.cut.branchTimelineId,
        ]) {
          const scope = { ...recovery.scope, timelineId };
          const context = constructTrustedExecutionContext({
            ...recovery.author,
            ...scope,
            grants: ["runtime:world-author", "runtime:world-command"],
          });
          await authoringBranches(db).materialize(context, scope);
          const id = previewStepCommandId(fence, timelineId);
          const revision = await commander.reader.revision(worldAuthorization(context), scope);
          const prepared = await commander.prepareBuilt(
            scope,
            context.principalId,
            id,
            ({ epochs }) => ({
              scope,
              epochs,
              previewStep: fence,
              command: {
                schemaVersion: 1,
                type: "world.advance",
                commandId: id,
                target: {
                  version: 1,
                  tenantId: scope.tenantId,
                  worldId: scope.worldId,
                  timelineId,
                  kind: "world",
                  id: scope.worldId,
                },
                expected: { partitionRevision: revision },
                issuedAt: TRUSTED_COMMAND_ISSUED_AT,
                context: {
                  version: 1,
                  correlationId: decodeOpaqueId(id, "CorrelationId"),
                  requestId: id,
                },
                attribution: {
                  effectiveActorId: context.principalId,
                  causalRootActionId: decodeOpaqueId("action:" + id, "ActionId"),
                },
                payload: {
                  schemaVersion: 1,
                  targetTime: rainTime + 1n,
                  maxInputs: 1024,
                  maxEvents: 4096,
                },
              },
            }),
          );
          expect((await commander.submit(prepared.input!, context)).value.status).toBe("committed");
        }
        const route = await commander.reader.route(worldAuthorization(recovery.author), {
          ...recovery.scope,
          timelineId: recovery.cut.branchTimelineId,
        });
        await expect(
          settlePreviewRun(db, recoveryInput, recovery.author, route, fence),
        ).rejects.toMatchObject({ code: "branch_run_conflict" });
      });
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:preview-settlement:%' AND target_address->>'timelineId'='${recovery.cut.branchTimelineId}'`,
        ),
      ).toBe("0");
      const recovered = await owner.request(
        "/v1/runtime/previews/fast-forward",
        recoveryDeclaration,
      );
      expect(recovered, JSON.stringify(recovered)).toMatchObject({
        status: 200,
        body: { stop: "horizon" },
      });
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.events WHERE timeline_id='${recovery.cut.branchTimelineId}' AND event_type='weather.changed'`,
        ),
      ).toBe("1");
      expect(await owner.request("/v1/runtime/previews/fast-forward", recoveryDeclaration)).toEqual(
        recovered,
      );
      const continued = await owner.request("/v1/runtime/previews/fast-forward", {
        ...pair,
        through: String(BigInt(pair.through) + 1n),
        runId: "after-rain",
        previousRunId: "registry",
        maxInputs: 1024,
        maxEvents: 4096,
        maxSpanMs: "1",
      });
      expect(continued, JSON.stringify(continued)).toMatchObject({
        status: 200,
        body: { stop: "horizon", through: String(BigInt(pair.through) + 1n) },
      });
      const { control: left, preview: right } = run.body as {
        control: { commandId: string };
        preview: { commandId: string };
      };
      const page = await owner.request("/v1/runtime/previews/compare", {
        ...pair,
        section: "physical-diff",
        controlCommandId: left.commandId,
        previewCommandId: right.commandId,
      });
      expect(page, JSON.stringify(page)).toMatchObject({
        status: 200,
        body: {
          section: "physical-diff",
          status: "changed",
          rows: expect.arrayContaining([
            {
              kind: "rule",
              id: `${id}@1`,
              change: "added",
              control: null,
              preview: {
                ruleId: id,
                version: 1,
                definition: expect.stringMatching(/^[a-f0-9]{64}$/u),
              },
            },
            {
              kind: "schedule",
              id: JSON.stringify(["rule", `${id}@1`]),
              change: "added",
              control: null,
              preview: {
                kind: "rule",
                ruleId: id,
                version: 1,
                everyMs: "86400000",
                offsetMs: String(rainTime % 86_400_000n),
              },
            },
          ]),
        },
      });
    },
    { modelRoutes: false, ruleExecution: "on" },
  );
}, 180_000);
