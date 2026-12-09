import { type CommandId, decodeOpaqueId } from "@clockgrove/contracts";
import {
  type ChangesetValidationInput,
  canonicalChangesetBytes,
  compileWorldChangeset,
  visibleStructuralRelationships,
} from "@clockgrove/domain";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "./authority-decision.js";
import type { ForkManifest } from "./timeline-forks.js";

export type BranchChangesetCatalog = Pick<
  ChangesetValidationInput,
  "pack" | "commands" | "commandEffects"
> & {
  readonly packContentHash: string;
};

export function changesetCommandId(
  scope: Pick<ForkManifest, "tenantId" | "worldId" | "branchTimelineId">,
  changesetId: string,
  opId: string,
): CommandId {
  const digest = sha256Hex(
    canonicalBytes([scope.tenantId, scope.worldId, scope.branchTimelineId, changesetId, opId]),
  );
  return decodeOpaqueId(`${TRUSTED_ID_PREFIX}changeset:${digest}`, "CommandId");
}

/** The parent state and routing partition come from branchBaseState's verified replay of the cut. */
export function compileAtFork(
  value: unknown,
  catalog: BranchChangesetCatalog,
  manifest: ForkManifest,
  routedPartitionId: string,
  world: ChangesetValidationInput["world"],
  branchCreatedSchedules?: ReadonlySet<string>,
) {
  const head = manifest.partitionHeads.find((entry) => entry.partitionId === routedPartitionId);
  if (
    manifest.pack.contentHash !== catalog.packContentHash ||
    manifest.tenantId !== world.tenantId ||
    manifest.worldId !== world.worldId ||
    manifest.parentTimelineId !== world.timelineId ||
    manifest.branchTimelineId === world.timelineId ||
    head?.statePartitionId !== world.partitionId ||
    BigInt(head.stateRevision) !== world.revision
  )
    throw new TypeError("changeset preparation requires the verified parent cut and its pack");

  // The physical creator scope cannot enumerate structural IDs with an endpoint outside its space.
  if (world.structuralRelationships) {
    const endpoints = new Set<string>(
      world.entities.filter((e) => e.spaceId === head.spaceId).map((e) => e.objectId),
    );
    world = { ...world, structuralRelationships: visibleStructuralRelationships(world, endpoints) };
  }
  const heads = manifest.partitionHeads.map(({ partitionId, stateRevision }) => ({
    partitionId,
    revision: BigInt(stateRevision),
  }));
  const plan = compileWorldChangeset(value, {
    ...catalog,
    world,
    routedPartitionId,
    heads,
    ...(branchCreatedSchedules && { branchCreatedSchedules }),
  });
  if (plan.status !== "applicable") return plan;
  return Object.freeze({
    ...plan,
    branchTimelineId: manifest.branchTimelineId,
    commands: Object.freeze(
      plan.commands.map((command) =>
        Object.freeze({
          ...command,
          commandId: changesetCommandId(manifest, plan.changeset.changesetId, command.payload.opId),
        }),
      ),
    ),
  });
}

/** The exact operation and grant evidence carried by the authoring admission decision. */
export function changesetApplicationDeclaration(
  plan: Extract<ReturnType<typeof compileAtFork>, { commands: unknown }>,
  manifestHash: string,
) {
  return {
    canonical: canonicalChangesetBytes(plan.changeset),
    parentTimelineId: plan.changeset.base.timelineId,
    branchTimelineId: plan.branchTimelineId,
    heads: plan.changeset.base.heads.map(({ partitionId, revision }) => ({
      partitionId,
      revision: String(revision),
    })),
    evidence: {
      id: plan.changeset.changesetId,
      hash: plan.changesetHash,
      manifestHash,
      grants: [...new Set(plan.commands.map((command) => command.grant))].toSorted(),
      commands: plan.commands.map(({ payload, commandId, type, version, grant }) => ({
        opId: payload.opId,
        payloadHash: sha256Hex(canonicalBytes(payload)),
        commandId,
        type,
        version,
        grant,
      })),
    },
  };
}

export function changesetAdmissionCommandId(
  principalId: string,
  requestId: string,
  branchTimelineId: string,
  allowed: boolean,
) {
  const digest = sha256Hex(canonicalBytes([principalId, requestId, branchTimelineId, allowed]));
  return decodeOpaqueId(`${TRUSTED_ID_PREFIX}changeset-admission:${digest}`, "CommandId");
}
