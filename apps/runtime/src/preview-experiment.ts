import { BranchRefusedError, canonicalBytes, isExperimentalPreview } from "@clockgrove/application";
import type { PairedPreviewAdvanceRequest, PreviewRuleExperiment } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { experimentalRuleSelection, type RuleDefinition } from "@clockgrove/domain";
import {
  canonicalSerialize,
  sha256Hex,
  worldRegistryIdentity,
  worldRuleCommandEffects,
} from "@clockgrove/kernel";
import {
  type PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlTimelineForks,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { installedChangesetCatalog } from "./authoring-catalog.js";
import { applyBranchChangeset } from "./branch-changesets.js";
import { PostgreSqlPreviewComparison } from "./preview-comparison.js";

/** Reapply the same accepted operations. Only the named signed rule version changes. */
export async function preparePreviewExperiment(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
  input: PreviewRuleExperiment,
  parent: TrustedExecutionContext,
) {
  const original = await new PostgreSqlPreviewComparison(client).experimentSource(input, parent);
  const mismatch = () => new BranchRefusedError("branch_base_mismatch");
  const { fixtureTurn, ...originalAdvance } = original.run.declaration;
  if (fixtureTurn || isExperimentalPreview(original.cut.manifest.forkRequestId)) throw mismatch();
  const old = experimentalRuleSelection(original.changeset.operations, input.ruleId);
  if (!old || input.ruleVersion <= old.rule.version) throw mismatch();
  const installed = await new PostgreSqlWorldOwnerReader(client).installedAuthoringResources(
    parent,
    input.scope,
    original.cut.manifest.pack,
  );
  const version = (v: number) => {
    const rows = installed.resources.filter(
      (r) => r.kind === "rules" && r.id === input.ruleId && r.version === v,
    );
    const row = rows[0];
    if (rows.length !== 1 || !row || row.sha256 !== sha256Hex(row.content)) throw mismatch();
    const rule = decodeResource(row.content, row.path) as RuleDefinition;
    if (rule.id !== input.ruleId || rule.version !== v) throw mismatch();
    return { rule, sha256: row.sha256 };
  };
  const prior = version(old.rule.version);
  const replacement = version(input.ruleVersion);
  if (canonicalSerialize(prior.rule) !== canonicalSerialize(old.rule)) throw mismatch();
  const pairId = sha256Hex(
    canonicalBytes({
      input,
      source: original.originalHash,
      cut: original.cut.manifestHash,
      rule: replacement.sha256,
    }),
  );
  const candidate = {
    ...original.changeset,
    operations: original.changeset.operations.map((op) =>
      op === old ? { ...op, rule: replacement.rule } : op,
    ),
  };
  const catalog = installedChangesetCatalog(installed, {
    commands: worldRegistryIdentity().commands.map(([type, version]) => ({ type, version })),
    commandEffects: worldRuleCommandEffects(),
  });
  const branches = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
  const verified = await branches.compileChangeset(
    parent,
    { ...input.scope, timelineId: input.previewTimelineId },
    candidate,
    catalog,
  );
  if (!("commands" in verified) || verified.manifestHash !== original.cut.manifestHash)
    throw mismatch();
  const pair = await new PostgreSqlTimelineForks(client, { artifacts }).forkPair(
    parent,
    {
      scope: input.scope,
      pairId,
      ...(original.cut.manifest.modelCallLimit === undefined
        ? {}
        : { modelCallLimit: original.cut.manifest.modelCallLimit }),
    },
    {
      original: original.cut,
      control: original.control,
      ...(input.base === "retained" ? { retained: branches } : {}),
    },
  );
  const applied = await applyBranchChangeset(
    client,
    branches,
    parent,
    { ...input.scope, timelineId: pair.previewTimelineId },
    candidate,
    catalog,
  );
  if (!("commands" in applied) || applied.status !== "ready")
    throw new BranchRefusedError(
      applied.status === "applying" ? "branch_apply_pending" : "branch_apply_failed",
    );
  if (applied.changesetHash !== verified.changesetHash) throw mismatch();
  const advance: PairedPreviewAdvanceRequest = {
    ...originalAdvance,
    action: "advance",
    runId: pairId,
    controlTimelineId: pair.controlTimelineId,
    previewTimelineId: pair.previewTimelineId,
  };
  return {
    advance,
    evidence: {
      label: "experimental" as const,
      runId: pairId,
      changesetId: input.changesetId,
      previewTimelineId: pair.previewTimelineId,
      controlTimelineId: pair.controlTimelineId,
      original: {
        runId: input.originalRunId,
        previewTimelineId: input.previewTimelineId,
        controlTimelineId: input.controlTimelineId,
        changesetHash: original.originalHash,
        previewCommandId: original.run.preview.id,
        controlCommandId: original.run.control.id,
      },
      changesetHash: applied.changesetHash,
      rule: {
        ruleId: input.ruleId,
        fromVersion: old.rule.version,
        toVersion: input.ruleVersion,
        fromHash: prior.sha256,
        toHash: replacement.sha256,
      },
    },
  };
}
