import {
  type BeliefCheckSubject,
  JOURNAL_EVENT_REGISTRY,
  type JournalExecuteResult,
  JournalRangeReader,
  type RecordWorldPerceptionsPorts,
  type RuntimeAuthorizationContext,
  recordWorldPerceptions,
  type SalienceScoringCandidate,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  type PostgreSqlDispatchStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlPerceptionStore,
  PostgreSqlRuleReplayReader,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { retainWork } from "./database-work.js";
import { HINT_PASS_DEADLINE_MS, PostgreSqlCommandOwner } from "./world-commands.js";

/**
 * Only the scoped system reader may cross private positions, which arrive without payloads. It reads
 * the recovery projection, which also carries the public visitor media and room speech characters perceive, and
 * what visitors found.
 */
export function physicalRecoveryReader(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
) {
  const prefix = "system:world:";
  return authorization.principalId.startsWith(prefix)
    ? new PostgreSqlRuleReplayReader(
        client,
        authorization,
        authorization.principalId.slice(prefix.length),
        "recovery",
      )
    : new JournalRangeReader(
        new PostgreSqlJournalRangeSource(client, authorization),
        JOURNAL_EVENT_REGISTRY,
      );
}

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
    beliefMaintenance: (caller, scope) =>
      new PostgreSqlPerceptionStore(client).beliefMaintenance(caller, scope),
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
    events: physicalRecoveryReader(client, authorization),
  };
}

/**
 * The post-commit pass that records a committed command's perceptions. It runs outside the command's
 * transaction as the world's system principal; a pass that fails or finds the cursor elsewhere leaves
 * the gap for the next pass to replay and record. It resolves `continue: true` when the cursor still
 * trails the command's events after a pass that moved it, so the owner schedules one more pass, and
 * `recorded: true` only when the pass wrote a perception, so the owner hints the actors perceptions
 * wake; a pass over events nobody perceived hints no one. `learned` names the actors whose episodes or
 * beliefs it wrote, so the owner's memory reads theirs again.
 */
export async function recordCommittedPerceptions(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
  result: JournalExecuteResult,
  observeBeliefChecks = false,
  observeSalience = false,
  through?: bigint,
  decayBefore?: number,
): Promise<{
  readonly covered?: bigint;
  readonly subscribers?: boolean;
  readonly continue: boolean;
  readonly recorded: boolean;
  readonly learned?: readonly string[];
  readonly beliefChecks?: readonly BeliefCheckSubject[];
  readonly salienceCandidates?: readonly SalienceScoringCandidate[];
}> {
  const declared = result.perceptions;
  const range = declared?.hearingRange;
  const first = range ?? result.events[0];
  const last = result.events.at(-1);
  if (declared === undefined || result.outcome === "rejected" || first === undefined)
    return { continue: false, recorded: false };
  if (!range && last === undefined) return { continue: false, recorded: false };
  const { tenantId, worldId, timelineId, partitionId } = first;
  const authorization = {
    tenantId,
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const scope = { tenantId, worldId, timelineId, partitionId };
  const cognition = {
    ...(declared.beliefs === undefined ? {} : { beliefs: declared.beliefs }),
    ...(declared.relationships === undefined ? {} : { relationships: declared.relationships }),
    observeBeliefChecks,
    observeSalience,
  };
  if (through !== undefined) {
    const batch = await new PostgreSqlPerceptionStore(client).recordLive(
      authorization,
      scope,
      result.events[0]!.partitionSequence - 1n,
      through,
      declared,
      cognition,
      decayBefore,
    );
    if (batch) {
      const { drafts, subscribers, ...details } = batch;
      return {
        continue: false,
        recorded: drafts.length > 0,
        subscribers,
        covered: through,
        ...details,
      };
    }
  }
  const pass = await recordWorldPerceptions(
    authorization,
    { tenantId, worldId, timelineId, partitionId },
    declared.policy,
    {
      from: range?.from ?? result.events[0]!.partitionSequence - 1n,
      to: range?.to ?? last!.partitionSequence,
      ...(declared.perceptions === undefined ? {} : { perceptions: declared.perceptions }),
      ...(declared.end === undefined ? {} : { end: declared.end }),
    },
    perceptionReplayPorts(client, artifacts, authorization),
    cognition,
  );
  return {
    covered: pass.recordedThrough,
    continue:
      pass.progressed && (through === undefined ? pass.trailing : pass.recordedThrough < through),
    recorded: pass.recorded > 0,
    ...(pass.learned === undefined ? {} : { learned: pass.learned }),
    ...(pass.beliefChecks === undefined ? {} : { beliefChecks: pass.beliefChecks }),
    ...(pass.salienceCandidates === undefined
      ? {}
      : { salienceCandidates: pass.salienceCandidates }),
  };
}

/** Rejects with `ETIMEDOUT` once a post-commit pass has run `HINT_PASS_DEADLINE_MS`. */
export async function hintPassDeadline<T>(
  operation: () => Promise<T>,
  deadlineMs = HINT_PASS_DEADLINE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("hint pass deadline"), { code: "ETIMEDOUT" })),
      deadlineMs,
    );
  });
  try {
    return await Promise.race([retainWork(operation()), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type DeathRecovery = Parameters<PostgreSqlDispatchStore["consumeWorldReaction"]>[1];

export function catchUpDeath(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
): DeathRecovery {
  return recoverDeathPages((page) => page(client, artifacts));
}

/** Keep connection cleanup inside each deadline so transport retry never waits on a hung page. */
export function recoverDeathPages(
  run: <T>(
    page: (client: PostgreSqlClient, artifacts: PostgreSqlArtifactStore) => Promise<T>,
  ) => Promise<T>,
  hint?: (scope: Parameters<DeathRecovery>[1]) => Promise<void>,
): DeathRecovery {
  return async (authorization, scope, through) => {
    for (;;) {
      const pass = await hintPassDeadline(() =>
        run(async (client, artifacts) => {
          const ports = perceptionReplayPorts(client, artifacts, authorization);
          if (((await ports.store.cursor(authorization, scope)) ?? 0n) >= through) return;
          const { behavior, perception } = new PostgreSqlCommandOwner(client).behaviorPorts(
            authorization,
            scope,
          );
          const declared = await perception.policyFor();
          if (declared === undefined) return;
          // The gap before a death can contain joint lifts. Body facts live outside the policies.
          const policy = declared.liftMap
            ? {
                ...declared,
                liftMap: { ...declared.liftMap, facts: await behavior.visitorFactsFor() },
              }
            : declared;
          const beliefs = await perception.beliefPolicyFor();
          const relationships = await perception.relationshipPolicyFor();
          const live =
            hint &&
            (await withClientTransaction(
              client,
              { begin: "BEGIN READ ONLY", authorization },
              async () => {
                const result = await client.query(
                  "SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
                  [scope.tenantId, scope.worldId, scope.timelineId],
                );
                return (result.rows[0] as { kind: string } | undefined)?.kind === "live";
              },
            ));
          const result = await recordWorldPerceptions(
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
          return { ...result, live };
        }),
      );
      if (!pass) return;
      if (pass.live && pass.recorded > 0) await hint?.(scope);
      if (pass.recordedThrough >= through) return;
      if (!pass.progressed) throw new Error("death perception cursor stalled");
    }
  };
}
