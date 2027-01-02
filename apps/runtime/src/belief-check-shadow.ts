import {
  type ArtifactStore,
  type BeliefCheckSubject,
  type DecisionShadowScope,
  JOURNAL_EVENT_REGISTRY,
  journalDecisionShadow,
  runBeliefCheckShadow,
  VerifiedJournal,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
  z,
} from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  PostgreSqlJournal,
  withClientTransaction,
  withTrace,
} from "@clockgrove/persistence";
import { now } from "./clock.js";
import { storeDecisionEvidence } from "./decision-evidence.js";
import { gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import { holdSpaceCall } from "./space-spend.js";
import { admittedShadowDecider } from "./usage-admission.js";

export type BeliefCheckRoute = Omit<DecisionShadowScope, "authorization" | "spaceId">;

interface BeliefCheckEnvironment extends ModelGatewayEnvironment {
  readonly BELIEF_CHECK_SHADOW_CONFIG?: string;
  readonly RUNTIME_SIGNING_SECRET?: string;
  readonly USAGE_WEBHOOK_SECRET?: string;
}

const micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const beliefCheckShadowConfig = z
  .object({
    policyVersion: z.string().min(1),
    modelAlias: z.string().min(1),
    model: z.string().min(1),
    confidenceThreshold: z.number().int().min(0).max(10000),
    maxCalls: z.number().int().positive(),
    maxCostMicrousd: micros.refine((value) => value > 0),
    maxBatchMicrousd: micros,
  })
  .strict();

/** Makes and journals an opt-in evaluation after the deterministic perception commit. */
export async function recordBeliefChecks(
  withClient: <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>,
  env: BeliefCheckEnvironment,
  scope: BeliefCheckRoute,
  subjects: readonly BeliefCheckSubject[],
  privateArtifacts: (client: PostgreSqlClient) => Promise<ArtifactStore>,
  adapter?: DecisionAdapter,
): Promise<void> {
  if (env.BELIEF_CHECK_SHADOW_CONFIG === undefined || subjects.length === 0) return;
  const policy = beliefCheckShadowConfig.parse(JSON.parse(env.BELIEF_CHECK_SHADOW_CONFIG));
  const authorization = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;
  const origins = await withClient(async (client) => {
    await privateArtifacts(client);
    return withClientTransaction(client, { authorization }, async () => {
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
          subjects.slice(0, policy.maxCalls).map((subject) => subject.commandId),
        ],
      );
      return route.rows as readonly { space_id: string; command_id: string; trace_id: string }[];
    });
  });
  const spaceId = origins[0]?.space_id;
  if (spaceId === undefined) return;
  const traces = new Map(origins.map((row) => [row.command_id, row.trace_id]));
  const choice = worldModelGateway(env);
  if (adapter === undefined && !choice.key)
    throw new Error("the belief check shadow has no decision route");
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    }),
    choice.name,
  );
  const gateway = engineGateway("belief-check-shadow", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => policy.maxBatchMicrousd),
    accounting: featureAccounting(withClient, { ...scope, spaceId }, "belief-check-shadow"),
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
  await runBeliefCheckShadow(
    subjects,
    policy,
    (subject) => {
      const commandId = subject.commandId;
      const traceId = traces.get(commandId);
      if (traceId === undefined) throw new Error("missing belief check receipt");
      const decider = admittedShadowDecider(
        gatewayShadowDecider(
          gateway,
          {
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            actorId: subject.objectId,
            principalId: authorization.principalId,
          },
          (request, outcome, artifactId) =>
            withClient(async (client) => {
              const { tenantId, worldId, timelineId, partitionId } = scope;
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
    (record) =>
      withClient((client) => {
        const raw = new PostgreSqlJournal(client);
        return journalDecisionShadow(
          new VerifiedJournal(raw, JOURNAL_EVENT_REGISTRY),
          { ...scope, spaceId, authorization },
          record,
          raw,
        );
      }),
  );
}
