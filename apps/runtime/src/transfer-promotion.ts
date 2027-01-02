import {
  AuthorizationRefusedError,
  allowDecision,
  type BranchChangesetCatalog,
  callerDecisionInputs,
  canonicalBytes,
  computePayloadHash,
  executePromotedOperation,
  JournalRevisionConflictError,
  type RuntimeAuthorizationScope,
  type RuntimeMetrics,
} from "@clockgrove/application";
import {
  decodeOpaqueId,
  decodePackUpgradeEvidence,
  type PackUpgradeEvidence,
  type PromotionAnswer,
  type PromotionConfirmation,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { RuleDefinition } from "@clockgrove/domain";
import {
  type PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
  readTransferPromotion,
  refusePreviewPromotionCredentials,
  withAtomicWorldCommands,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { installedAuthoringDefinitions, installedChangesetCatalog } from "./authoring-catalog.js";
import { authoredPhysicalCommand } from "./branch-changesets.js";
import { PostgreSqlCommandOwner } from "./world-commands.js";

type PromotionParameters = [
  client: PostgreSqlClient,
  branches: PostgreSqlBranchTimelines,
  author: TrustedExecutionContext,
  branch: RuntimeAuthorizationScope,
  value: unknown,
  catalog: BranchChangesetCatalog,
  promotionId: string,
  answers: readonly PromotionAnswer[],
  confirmation: PromotionConfirmation,
  packUpgrade?: PackUpgradeEvidence,
  metrics?: RuntimeMetrics,
];

/** Display the current operations under the verified installed catalog. */
export async function reviewPhysicalPromotion(
  client: PostgreSqlClient,
  branches: PostgreSqlBranchTimelines,
  author: TrustedExecutionContext,
  branch: RuntimeAuthorizationScope,
  value: unknown,
  catalog: BranchChangesetCatalog,
  promotionId: string,
  answers: readonly PromotionAnswer[],
  confirmation?: PromotionConfirmation,
  upgrade?: PackUpgradeEvidence,
) {
  const packUpgrade = upgrade === undefined ? undefined : decodePackUpgradeEvidence(upgrade);
  if (
    !author.timelineId ||
    author.tenantId !== branch.tenantId ||
    author.worldId !== branch.worldId ||
    author.spaceId !== branch.spaceId ||
    !author.grants.some((g) => g === "runtime:world-author") ||
    !author.privacyCeiling.allowedCategories.includes("public_scene")
  )
    throw new AuthorizationRefusedError("review requires its current live author");
  await refusePreviewPromotionCredentials(client, author, branch, promotionId, [
    value,
    answers,
    confirmation,
  ]);
  const installed = await new PostgreSqlWorldOwnerReader(client).installedAuthoringResources(
    author,
    { ...branch, timelineId: author.timelineId },
  );
  if (
    packUpgrade &&
    (packUpgrade.priorInstallation.contentHash !== installed.contentHash ||
      packUpgrade.priorInstallation.packId !== installed.packId ||
      packUpgrade.priorInstallation.version !== installed.packVersion ||
      packUpgrade.artifact.packId !== installed.packId ||
      packUpgrade.artifact.contentHash === installed.contentHash ||
      packUpgrade.migrationIds.length === 0)
  )
    throw new AuthorizationRefusedError(
      "pack upgrade requires the current installation and migration identities",
    );
  const verified = installedChangesetCatalog(installed, catalog, catalog.pack.assets);
  return branches.preparePromotion(
    author,
    branch,
    value,
    verified,
    promotionId,
    answers,
    confirmation,
    (
      await new PostgreSqlCommandOwner(client).behavior(author, {
        ...branch,
        timelineId: author.timelineId,
      })
    ).policy.previewSeedStock,
    installed.resources
      .filter((resource) => resource.kind === "rules")
      .map((resource) => decodeResource(resource.content, resource.path) as RuleDefinition),
    installedAuthoringDefinitions(installed, verified.pack, branch.spaceId),
    packUpgrade,
  );
}

/** Commit the confirmed ordered commands through one ordinary live journal transaction. */
export async function commitPhysicalPromotion(...args: PromotionParameters) {
  const [
    client,
    branches,
    author,
    branch,
    value,
    catalog,
    promotionId,
    answers,
    confirmation,
    packUpgrade,
    metrics,
  ] = args;
  const { worldMembershipId, principalId } = author;
  if (
    !worldMembershipId ||
    !author.timelineId ||
    author.timelineId === branch.timelineId ||
    author.tenantId !== branch.tenantId ||
    author.worldId !== branch.worldId ||
    author.spaceId !== branch.spaceId ||
    !author.privacyCeiling.allowedCategories.includes("public_scene") ||
    !author.grants.some((g) => g === "runtime:world-author") ||
    !author.grants.some((g) => g === "runtime:world-command")
  )
    throw new AuthorizationRefusedError(
      "promotion requires current live author and command grants",
    );
  const live = { ...branch, timelineId: author.timelineId };
  const requestHash = computePayloadHash([
    branch,
    promotionId,
    value,
    answers,
    confirmation,
    ...(packUpgrade ? [packUpgrade] : []),
  ]);
  const read = async () => {
    const prior = await readTransferPromotion(client, author, live, worldMembershipId, promotionId);
    return (
      prior &&
      (prior.requestHash === requestHash ? prior : { status: "idempotency_conflict" as const })
    );
  };
  const previous = await read();
  if (previous) return previous;
  const plan = await reviewPhysicalPromotion(
    client,
    branches,
    author,
    branch,
    value,
    catalog,
    promotionId,
    answers,
    confirmation,
    packUpgrade,
  );
  if (plan.status !== "confirmed") {
    const completed = await read();
    if (completed) return completed;
    return plan;
  }
  if (
    plan.commands.length === 0 ||
    plan.commands.some(
      (op) =>
        !/^world\.(?:environment|resource)\.seed$|^world\.(?:entity|component|relationship|portal|space|schedule|policy-reference|asset-binding)\.(?:create|update|remove)$|^world\.rule\.(?:put|remove)$|^world\.space\.move$/u.test(
          op.type,
        ),
    )
  )
    return { status: "unsupported_commit" as const };
  const reader = new PostgreSqlWorldOwnerReader(client);
  const route = await reader.route(author, live, true);
  const initial = plan.changeset.base.heads.find((h) => h.partitionId === route.partitionId);
  if (route.partitionId !== plan.partitionId || !initial)
    return { status: "live_head_moved" as const };
  const installed = await reader.installedAuthoringResources(author, live);
  const verified = installedChangesetCatalog(installed, args[5], args[5].pack.assets);
  const ports = {
    branchAuthoringDefinitions: installedAuthoringDefinitions(
      installed,
      verified.pack,
      live.spaceId,
    ),
  };
  try {
    const { tenantId, worldId, timelineId } = live;
    await withAtomicWorldCommands(client, author, async (transaction) => {
      let revision = initial.revision;
      const transactionalOwner = new PostgreSqlCommandOwner(transaction);
      for (const op of plan.commands) {
        const commandId = op.commandId;
        const command = authoredPhysicalCommand(author, live, op, worldMembershipId, {
          partitionRevision: revision,
        });
        const authorityDecision = allowDecision({
          tenantId,
          worldId,
          timelineId,
          commandId,
          attribution: command.attribution,
          inputs: {
            principalId,
            worldMembershipId,
            roles: author.roles,
            grants: author.grants,
            privacyCeiling: author.privacyCeiling,
            ...callerDecisionInputs(author),
            promotion: {
              packUpgrade,
              id: plan.promotionId,
              branchTimelineId: plan.branchTimelineId,
              changesetId: decodeOpaqueId(plan.originalChangesetId, "ChangesetId"),
              originalHash: plan.originalHash,
              manifestHash: plan.manifestHash,
              rebasedHash: plan.changesetHash,
              operationsHash: plan.operationsHash,
              requestHash,
              confirmationDocument: plan.confirmationDocument,
              answersDocument: new TextDecoder().decode(canonicalBytes({ answers, confirmation })),
            },
          },
        });
        const result = await executePromotedOperation(
          {
            authorization: author,
            command,
            commandBytes: canonicalBytes(command),
            route,
            authorityDecision,
          },
          {
            ...ports,
            ...transactionalOwner.behaviorPorts(author, live),
            journal: new PostgreSqlWorldCommandJournal(
              transaction,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              metrics,
            ),
          },
        );
        if (result.outcome !== "committed" || result.value.status !== "committed")
          throw new AuthorizationRefusedError("promotion command refused");
        revision = BigInt(result.value.revision);
      }
    });
  } catch (error) {
    // A racing first commit can win while this caller revalidates. A fresh read is needed even if
    // the database returned a stale head or a unique decision key.
    const prior = await read();
    if (prior) return prior;
    if ((error as { code?: string }).code === "CG061")
      return { status: "idempotency_conflict" as const };
    if ((error as { code?: string }).code === "42501")
      throw new AuthorizationRefusedError("current live promotion permission required");
    if (
      error instanceof JournalRevisionConflictError ||
      (error as { code?: string }).code === "CG060"
    )
      return { status: "live_head_moved" as const };
    throw error;
  }
  const committed = await read();
  if (!committed)
    throw new AuthorizationRefusedError("promotion receipt unavailable to current member");
  return committed;
}
