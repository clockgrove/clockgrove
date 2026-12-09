import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { withClient } from "./world-fixture.js";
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
      const { cut, scope, author, common, catalog } = await authoringFixture(owner, "rule-compare");
      const control = await forkFixtureWorld(owner, "rule-compare-control");
      const id = "fixture.periodic-rain";
      const weather = { type: "world.weather.set", version: 2 };
      const rule = {
        schemaVersion: 1,
        id,
        version: 1,
        trigger: { kind: "schedule", everyMs: 86_400_000n, offsetMs: 5n },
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
      const ready = await withClient(owner.fixture.environment, (db) =>
        applyBranchChangeset(
          db,
          authoringBranches(db),
          author,
          scope,
          {
            ...common,
            changesetId,
            intentSummary: "Declare periodic rain and remove the cedar’s conversation mode.",
            requiredGrants: [{ grant: "world.author.rules" }, { grant: "world.author.entities" }],
            operations: [
              { opId: "periodic", action: "create", target: "rule", id, symbol: null, rule },
              {
                opId: "remove-voice",
                action: "remove",
                target: "component",
                id: { id: "fixture.cedar/clockgrove.conversation-mode@1" },
              },
            ],
          },
          {
            ...catalog,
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
      expect(ready).toMatchObject({
        status: "ready",
        commands: [
          { type: "world.rule.put", receipt: { status: "committed" } },
          { type: "world.component.remove", receipt: { status: "committed" } },
        ],
      });
      const pair = {
        version: 1,
        ...owner.scope,
        changesetId,
        controlTimelineId: control.branchTimelineId,
        previewTimelineId: cut.branchTimelineId,
        through: String(BigInt(cut.manifest.forkSimulationTime) + 1n),
      };
      const run = await owner.request("/v1/runtime/previews/fast-forward", {
        ...pair,
        runId: "registry",
        maxInputs: 1024,
        maxEvents: 4096,
        maxSpanMs: "1",
      });
      expect(run, JSON.stringify(run)).toMatchObject({
        status: 200,
        body: { stop: "horizon", through: pair.through },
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
              kind: "component",
              id: JSON.stringify(["fixture.cedar", "conversation-mode"]),
              change: "removed",
              control: {
                object: "fixture.cedar",
                type: "conversation-mode",
                mode: "interpreted",
                definition: expect.stringMatching(/^[a-f0-9]{64}$/u),
              },
              preview: null,
            },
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
              preview: { kind: "rule", ruleId: id, version: 1, everyMs: "86400000", offsetMs: "5" },
            },
          ]),
        },
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
