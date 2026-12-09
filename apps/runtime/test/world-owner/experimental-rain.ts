import type { TimelineId } from "@clockgrove/contracts";
import { worldRuleCommandEffects } from "@clockgrove/kernel";
import { expect } from "vitest";
import { applyBranchChangeset } from "../../src/branch-changesets.js";
import { experimentalRainRule, withClient } from "../world-fixture.js";
import { authoringBranches, type authoringFixture } from "./authoring.js";
import type { NativeWorldOwner } from "./native-harness.js";

/** Record the authorized version-one edit, paired clock outcomes and public intent comparison. */
export async function originalRainComparison(
  owner: NativeWorldOwner,
  ctx: Awaited<ReturnType<typeof authoringFixture>>,
  controlTimelineId: TimelineId,
) {
  const changesetId = "original-weather";
  const rule = experimentalRainRule(1);
  const template = {
    ...ctx.common,
    changesetId,
    intentSummary: "Create a clearing and set rainfall when the paired clock advances.",
    requiredGrants: [{ grant: "world.author.rules" }, { grant: "world.author.spaces" }],
    operations: [
      { opId: "a-rule", action: "update", target: "rule", id: { id: rule.id }, rule },
      {
        opId: "b-space",
        action: "create",
        target: "space",
        id: "experiment-clearing",
        symbol: null,
        region: {
          regionId: "experiment-clearing",
          version: 1,
          frameId: "frame-grove",
          frameVersion: 1,
          shape: { kind: "circle", center: [30n, 30n], radius: 2n },
        },
      },
    ],
  };
  const original = await withClient(owner.fixture.environment, (client) =>
    applyBranchChangeset(client, authoringBranches(client), ctx.author, ctx.scope, template, {
      ...ctx.catalog,
      commands: [{ type: "world.weather.set", version: 2 }],
      commandEffects: worldRuleCommandEffects(),
    }),
  );
  expect(
    original,
    JSON.stringify(original, (_, v) => (typeof v === "bigint" ? String(v) : v)),
  ).toMatchObject({ status: "ready" });
  const common = {
    version: 1,
    ...owner.scope,
    changesetId,
    previewTimelineId: ctx.cut.branchTimelineId,
    controlTimelineId: controlTimelineId,
  };
  const through = (BigInt(ctx.cut.manifest.forkSimulationTime) + 1000n).toString();
  const requested = {
    ...common,
    runId: "original-weather-run",
    through,
    maxInputs: 256,
    maxEvents: 4096,
  };
  const first = await owner.request("/v1/runtime/previews/fast-forward", requested);
  expect(first, JSON.stringify(first)).toMatchObject({
    status: 200,
    body: { stop: "horizon" },
  });
  const exact = first.body as {
    preview: { commandId: string };
    control: { commandId: string };
  };
  const compare = (pair: typeof common, runId: string, step: typeof exact) =>
    owner.request("/v1/runtime/previews/compare", {
      ...pair,
      section: "intent",
      runId,
      through,
      controlCommandId: step.control.commandId,
      previewCommandId: step.preview.commandId,
    });
  const exactIntent = await compare(common, requested.runId, exact);
  expect(exactIntent).toMatchObject({
    status: 200,
    body: { section: "intent", status: "ready" },
  });
  return { rule, requested, through, first, exact, exactIntent, common, compare };
}
