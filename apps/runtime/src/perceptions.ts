import {
  type BeliefCheckSubject,
  JOURNAL_EVENT_REGISTRY,
  type JournalExecuteResult,
  JournalRangeReader,
  type RecordWorldPerceptionsPorts,
  type RuntimeAuthorizationContext,
  recordWorldPerceptions,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  type PostgreSqlDispatchStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlPerceptionStore,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { PostgreSqlCommandOwner } from "./world-commands.js";

/** The same fork-aware replay composition serves recovery and exact cognitive rebuilds. */
export function perceptionReplayPorts(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
  authorization: RuntimeAuthorizationContext,
): RecordWorldPerceptionsPorts {
  return {
    store: new PostgreSqlPerceptionStore(client),
    guideReadings: (caller, scope, through, commandId) =>
      new PostgreSqlPerceptionStore(client).guideReadings(caller, scope, through, commandId, true),
    perceptionBaseline: (caller, scope, actorId) =>
      new PostgreSqlBranchTimelines(client, { artifacts, decodeResource }).cognitionBaseline(
        caller,
        scope,
        actorId,
      ),
    snapshots: new PostgreSqlSnapshotStore(client),
    artifacts,
    birth: new PostgreSqlWorldProvisioningStore(client),
    decodeResource,
    events: new JournalRangeReader(
      new PostgreSqlJournalRangeSource(client, authorization),
      JOURNAL_EVENT_REGISTRY,
    ),
  };
}

/**
 * The post-commit pass that records a committed command's perceptions. It runs outside the command's
 * transaction as the world's system principal; a pass that fails or finds the cursor elsewhere leaves
 * the gap for the next pass to replay and record. It resolves `continue: true` when the cursor still
 * trails the command's events after a pass that moved it, so the owner schedules one more pass, and
 * `recorded: true` only when the pass wrote a perception, so the owner hints the actors perceptions
 * wake; a pass over events nobody perceived hints no one.
 */
export async function recordCommittedPerceptions(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
  result: JournalExecuteResult,
  observeBeliefChecks = false,
): Promise<{
  readonly continue: boolean;
  readonly recorded: boolean;
  readonly beliefChecks?: readonly BeliefCheckSubject[];
}> {
  const declared = result.perceptions;
  const first = result.events[0];
  const last = result.events.at(-1);
  if (declared === undefined || result.outcome === "rejected" || first === undefined)
    return { continue: false, recorded: false };
  if (last === undefined) return { continue: false, recorded: false };
  const { tenantId, worldId, timelineId, partitionId } = first;
  const authorization = {
    tenantId,
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const pass = await recordWorldPerceptions(
    authorization,
    { tenantId, worldId, timelineId, partitionId },
    declared.policy,
    {
      from: first.partitionSequence - 1n,
      to: last.partitionSequence,
      ...(declared.perceptions === undefined ? {} : { perceptions: declared.perceptions }),
      ...(declared.end === undefined ? {} : { end: declared.end }),
    },
    perceptionReplayPorts(client, artifacts, authorization),
    {
      ...(declared.beliefs === undefined ? {} : { beliefs: declared.beliefs }),
      ...(declared.relationships === undefined ? {} : { relationships: declared.relationships }),
      observeBeliefChecks,
    },
  );
  return {
    continue: pass.trailing && pass.progressed,
    recorded: pass.recorded > 0,
    ...(pass.beliefChecks === undefined ? {} : { beliefChecks: pass.beliefChecks }),
  };
}

/** A redelivery resumes at the durable cursor, even if the last owner died before its hint. */
export function catchUpDeath(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
): Parameters<PostgreSqlDispatchStore["consumeWorldReaction"]>[1] {
  return async (authorization, scope, through) => {
    const ports = perceptionReplayPorts(client, artifacts, authorization);
    if (((await ports.store.cursor(authorization, scope)) ?? 0n) >= through) return;
    const { perception } = new PostgreSqlCommandOwner(client).behaviorPorts(authorization, scope);
    const policy = await perception.policyFor();
    if (policy === undefined) return;
    const beliefs = await perception.beliefPolicyFor();
    const relationships = await perception.relationshipPolicyFor();
    for (;;) {
      const pass = await recordWorldPerceptions(
        authorization,
        scope,
        policy,
        { from: 0n, to: through },
        ports,
        {
          ...(beliefs === undefined ? {} : { beliefs }),
          ...(relationships === undefined ? {} : { relationships }),
        },
      );
      if (pass.recordedThrough >= through) return;
      if (!pass.progressed) throw new Error("death perception cursor stalled");
    }
  };
}
