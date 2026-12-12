import {
  AuthorizationRefusedError,
  allowDecision,
  type BranchChangesetCatalog,
  callerDecisionInputs,
  canonicalBytes,
  executeBranchChangesetCommand,
  type JournalPostCommitNotifier,
  type RuntimeAuthorizationScope,
  type RuntimeMetrics,
  TRUSTED_COMMAND_ISSUED_AT,
} from "@clockgrove/application";
import { type CommandEnvelope, decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { AuthoringDefinitions } from "@clockgrove/domain";
import {
  type PostgreSqlBranchTimelines,
  PostgreSqlChangesetApplications,
  type PostgreSqlClient,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { installedAuthoringDefinitions, installedChangesetCatalog } from "./authoring-catalog.js";
import { PostgreSqlCommandOwner } from "./world-commands.js";

/** Admit a caller-authored edit at the verified fork, then resume at its first undecided command. */
export async function applyBranchChangeset(
  client: PostgreSqlClient,
  branches: PostgreSqlBranchTimelines,
  author: TrustedExecutionContext,
  scope: RuntimeAuthorizationScope,
  value: unknown,
  catalog: BranchChangesetCatalog,
  notifier?: JournalPostCommitNotifier,
  metrics?: RuntimeMetrics,
) {
  let definitions: AuthoringDefinitions | undefined;
  const plan = await branches.admitChangeset(author, scope, value, async () => {
    const installed = await new PostgreSqlWorldOwnerReader(client).installedAuthoringResources(
      author,
      scope,
    );
    const pinned = installedChangesetCatalog(installed, catalog, catalog.pack.assets);
    definitions = installedAuthoringDefinitions(installed, pinned.pack, scope.spaceId);
    return pinned;
  });
  if (!("commands" in plan)) return plan;
  if (!definitions) throw new Error("admitted changeset requires its installed definitions");
  const membershipId = author.worldMembershipId;
  if (
    !membershipId ||
    author.tenantId !== scope.tenantId ||
    author.worldId !== scope.worldId ||
    author.spaceId !== scope.spaceId ||
    plan.branchTimelineId !== scope.timelineId ||
    author.timelineId !== plan.changeset.base.timelineId
  )
    throw new AuthorizationRefusedError("changeset requires its current parent author");
  const id = plan.changeset.changesetId;
  const store = new PostgreSqlChangesetApplications(client);
  const read = async () => {
    const row = await store.read(author, { ...scope, membershipId }, id);
    if (!row || row.changesetHash !== plan.changesetHash)
      throw new AuthorizationRefusedError("registered changeset and current author required");
    return row;
  };
  const initial = await read();
  if (initial.status !== "applying") return initial;
  const owner = new PostgreSqlCommandOwner(client);
  const journal = new PostgreSqlWorldCommandJournal(
    client,
    notifier,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    metrics,
  );
  for (const [index, prepared] of plan.commands.entries()) {
    const registered = initial.commands[index];
    if (registered?.commandId !== prepared.commandId)
      throw new Error("registered command mismatch");
    if (registered.receipt !== null) continue;
    const route = await branches.materialize(author, scope, "runtime:world-author", {
      id,
      command: registered,
    });
    const command = authoredPhysicalCommand(author, scope, prepared, membershipId);
    const result = await executeBranchChangesetCommand(
      {
        authorization: author,
        command,
        commandBytes: canonicalBytes(command),
        route: { partitionId: route.partitionId, spaceId: route.spaceId, streamId: route.streamId },
        authorityDecision: allowDecision({
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          commandId: command.commandId,
          attribution: command.attribution,
          inputs: {
            principalId: author.principalId,
            worldMembershipId: membershipId,
            roles: author.roles,
            grants: author.grants,
            privacyCeiling: author.privacyCeiling,
            ...callerDecisionInputs(author),
          },
        }),
      },
      id,
      { journal, branchAuthoringDefinitions: definitions, ...owner.behaviorPorts(author, scope) },
    );
    if (result.outcome === "rejected") break;
  }
  return read();
}

/** Stable bytes across a crash or concurrent retry of the same admitted command. */
export function authoredPhysicalCommand(
  author: TrustedExecutionContext,
  scope: RuntimeAuthorizationScope,
  prepared: Pick<CommandEnvelope<string, unknown>, "commandId" | "type" | "payload">,
  membershipId: NonNullable<TrustedExecutionContext["worldMembershipId"]>,
  expected: CommandEnvelope<string, unknown>["expected"] = {},
): CommandEnvelope<string, unknown> {
  const { commandId, type, payload } = prepared;
  const { tenantId, worldId, timelineId } = scope;
  return {
    schemaVersion: 1,
    commandId,
    type,
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected,
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      principalId: author.principalId,
      worldMembershipId: membershipId,
      effectiveActorId: author.principalId,
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload,
  };
}
