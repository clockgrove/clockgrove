import {
  AuthorizationRefusedError,
  decodePartitionState,
  type PartitionReplayPorts,
  type PartitionReplayResult,
  type ReplayStart,
  readdressBranchState,
  replayPartition,
  type WorldPartitionScope,
  worldStateHash,
} from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type PartitionHistoryCut,
  type PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlSnapshotStore,
  type PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { OBSERVE_GRANT } from "./inspector.js";
import { PostgreSqlLivingSceneReader } from "./observation.js";
import type { RuntimeScope } from "./types.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

/** Active live scene or retained physical branch state under the same public observation grant. */
export async function readObservedHistory(
  client: PostgreSqlClient,
  owner: PostgreSqlWorldOwnerReader,
  context: TrustedExecutionContext,
  scope: RuntimeScope,
  branches?: Pick<PostgreSqlBranchTimelines, "readHistoryCut" | "readHistoryStart">,
) {
  assertWorldCommandContext(context, scope, OBSERVE_GRANT);
  if (!context.privacyCeiling.allowedCategories.includes("public_scene"))
    throw new AuthorizationRefusedError("public scene refused");
  const authorization = {
    ...worldAuthorization(context),
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  const cut = await branches?.readHistoryCut(authorization, scope);
  if (!cut)
    return {
      ...(await new PostgreSqlLivingSceneReader(owner).hydrateObserved(scope, context)),
      cut,
    };
  const committed = await new PostgreSqlSnapshotStore(client).readCommitted(authorization, {
    ...scope,
    partitionId: cut.partitionId,
  });
  const base = !committed ? await branches?.readHistoryStart(authorization, scope) : undefined;
  const state = committed ? decodePartitionState(committed.stored).state : base?.state;
  if (!state) throw new AuthorizationRefusedError("fork history unavailable");
  return {
    authorization,
    cut,
    stored: {
      spaceId: scope.spaceId,
      partitionId: cut.partitionId,
      packId: cut.packId,
      packVersion: cut.packVersion,
      packContentHash: cut.packContentHash,
      document: { state },
      coveredHeadSequence: committed?.coveredPartitionSequence ?? cut.coveredPartitionSequence,
    },
  };
}

/** Fold original parent envelopes in their own world, then readdress only physical state at the cut. */
export async function replayHistory(
  scope: WorldPartitionScope,
  start: ReplayStart,
  to: bigint,
  ports: PartitionReplayPorts,
  cut?: PartitionHistoryCut,
): Promise<{ source: PartitionReplayResult; view: PartitionReplayResult }> {
  if (!cut || start.state.timelineId === scope.timelineId) {
    const result = await replayPartition(scope, start, to, ports);
    return { source: result, view: result };
  }
  const parent = { ...scope, timelineId: cut.parentTimelineId };
  const prefix = await replayPartition(
    parent,
    start,
    to < cut.coveredPartitionSequence ? to : cut.coveredPartitionSequence,
    ports,
  );
  const state = readdressBranchState(
    prefix.state,
    { ...parent, partitionId: prefix.state.partitionId },
    scope.timelineId,
  );
  const branch = { ...prefix, state, stateHash: worldStateHash(state) };
  if (to <= cut.coveredPartitionSequence)
    return { source: to === cut.coveredPartitionSequence ? branch : prefix, view: branch };
  const suffix = await replayPartition(scope, branch, to, ports);
  const result = {
    ...suffix,
    start: prefix.start,
    eventsApplied: prefix.eventsApplied + suffix.eventsApplied,
  };
  return { source: result, view: result };
}
