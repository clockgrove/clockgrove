import {
  type ArtifactStore,
  runSalienceScoring,
  type SalienceScoringCandidate,
  type SalienceScoringResult,
  salienceScoringContext,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  PostgreSqlPerceptionStore,
  PostgreSqlSnapshotStore,
  withClientTransaction,
  withTrace,
} from "@clockgrove/persistence";
import { type BeliefCheckRoute, beliefCheckShadowConfig } from "./belief-check-shadow.js";
import { now } from "./clock.js";
import { storeDecisionEvidence } from "./decision-evidence.js";
import { gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import { holdSpaceCall } from "./space-spend.js";
import { admittedShadowDecider } from "./usage-admission.js";

export type SalienceScoringRoute = BeliefCheckRoute;

interface SalienceScoringEnvironment extends ModelGatewayEnvironment {
  readonly SALIENCE_SCORING_CONFIG?: string;
  readonly RUNTIME_SIGNING_SECRET?: string;
  readonly USAGE_WEBHOOK_SECRET?: string;
}

/** The same JSON shape as the belief check's configuration. */
export const salienceScoringConfig = beliefCheckShadowConfig;

/**
 * Scores the candidates of a live perception commit at point `episode-salience` and offers each
 * confident, salient answer as a model-scored episode. Without configuration, candidates, a live
 * receipt, budget, answer or confidence it offers nothing, and the table's answer stands.
 */
export async function recordSalienceScores(
  withClient: <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>,
  env: SalienceScoringEnvironment,
  scope: SalienceScoringRoute,
  candidates: readonly SalienceScoringCandidate[],
  privateArtifacts: (client: PostgreSqlClient) => Promise<ArtifactStore>,
  adapter?: DecisionAdapter,
): Promise<readonly SalienceScoringResult[]> {
  if (env.SALIENCE_SCORING_CONFIG === undefined || candidates.length === 0) return [];
  const policy = salienceScoringConfig.parse(JSON.parse(env.SALIENCE_SCORING_CONFIG));
  const tenantId = decodeOpaqueId(scope.tenantId, "TenantId");
  const principalId = decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId");
  const authorization = {
    tenantId,
    principalId,
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;
  const cognition = {
    tenantId,
    principalId,
    privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
  } as const;
  const partition = {
    tenantId,
    worldId: decodeOpaqueId(scope.worldId, "WorldId"),
    timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
  };
  const prepared = await withClient(async (client) => {
    await privateArtifacts(client);
    const origins = await withClientTransaction(client, { authorization }, async () => {
      const route = await client.query(
        `SELECT s.space_id, r.command_id, r.trace_id FROM clockgrove.streams s
           JOIN clockgrove.timelines t USING (tenant_id, world_id, timeline_id)
           JOIN clockgrove.command_receipts r ON r.tenant_id = s.tenant_id
            AND r.command_id = ANY($6::text[])
            AND r.target_address->>'worldId' = s.world_id
            AND r.target_address->>'timelineId' = s.timeline_id
          WHERE s.tenant_id = $1 AND s.world_id = $2 AND s.timeline_id = $3
            AND s.partition_id = $4 AND s.stream_id = $5 AND t.kind = 'live'`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.partitionId,
          scope.streamId,
          candidates.slice(0, policy.maxCalls).map((candidate) => candidate.commandId),
        ],
      );
      return route.rows as readonly { space_id: string; command_id: string; trace_id: string }[];
    });
    if (origins.length === 0) return undefined;
    const subjects = await salienceScoringContext(cognition, partition, candidates, {
      store: new PostgreSqlPerceptionStore(client),
      snapshots: new PostgreSqlSnapshotStore(client),
    });
    return { origins, subjects };
  });
  const spaceId = prepared?.origins[0]?.space_id;
  if (prepared === undefined || spaceId === undefined) return [];
  const traces = new Map(prepared.origins.map((row) => [row.command_id, row.trace_id]));
  // The world's chosen gateway, as every runtime model call: an unknown name resolves no key.
  const choice = worldModelGateway(env);
  if (adapter === undefined && !choice.key)
    throw new Error("salience scoring has no decision route");
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    }),
    choice.name,
  );
  const gateway = engineGateway("salience-scoring", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => policy.maxBatchMicrousd),
    accounting: featureAccounting(withClient, { ...scope, spaceId }, "salience-scoring"),
    safetyIdentifier: modelSafetyIdentifier(env.RUNTIME_SIGNING_SECRET),
    now,
  });
  const hold = () =>
    holdSpaceCall({
      connect: withClient,
      scope: { ...scope, spaceId },
      source: "background",
      usageSecret: env.USAGE_WEBHOOK_SECRET,
    });
  // Hold no PostgreSQL transaction or connection while awaiting a model response.
  const results = await runSalienceScoring(
    prepared.subjects,
    policy,
    (subject) => {
      const commandId = subject.commandId;
      const traceId = traces.get(commandId);
      if (traceId === undefined) throw new Error("missing salience scoring receipt");
      const decider = admittedShadowDecider(
        gatewayShadowDecider(
          gateway,
          {
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            actorId: subject.objectId,
            principalId,
          },
          (request, outcome, artifactId) =>
            withClient(async (client) => {
              const { worldId, timelineId, partitionId } = scope;
              await storeDecisionEvidence(
                client,
                await privateArtifacts(client),
                {
                  ...authorization,
                  privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
                },
                decodeBrowserScope({ tenantId, worldId, timelineId, spaceId }),
                null,
                "private_cognition",
                request,
                outcome,
                artifactId,
                partitionId,
              );
            }),
        ),
        hold,
      );
      return { pick: (request) => withTrace({ traceId, commandId }, () => decider!.pick(request)) };
    },
    async (episode) => {
      await withClient((client) =>
        new PostgreSqlPerceptionStore(client).proposeEpisode(cognition, partition, episode),
      );
    },
  );
  const fallbacks = results.filter((result) => result.episodeId === null);
  if (fallbacks.length > 0) {
    await withClient(async (client) => {
      const artifacts = await privateArtifacts(client);
      for (const result of fallbacks) {
        // A call-limit fallback never reaches the gateway's decision evidence writer.
        await artifacts.put(cognition, {
          ...partition,
          spaceId: decodeOpaqueId(spaceId, "SpaceId"),
          artifactId: decodeOpaqueId(
            `salience:${sha256Hex(canonicalBytes([partition, result]))}`,
            "ArtifactId",
          ),
          bytes: new TextEncoder().encode(JSON.stringify(result)),
          mediaType: "application/json",
          privacyClass: "private_cognition",
          retentionClass: "durable",
        });
      }
    });
  }
  return results;
}
