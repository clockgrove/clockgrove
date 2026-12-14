import {
  type BeliefCheckSubject,
  type DecisionShadowScope,
  JOURNAL_EVENT_REGISTRY,
  journalDecisionShadow,
  runBeliefCheckShadow,
  VerifiedJournal,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  type DecisionAdapter,
  decisionAlias,
  InMemoryModelBudget,
  z,
} from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  PostgreSqlJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { now } from "./clock.js";
import { gatewayShadowDecider } from "./decision-shadow.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";

export type BeliefCheckRoute = Omit<DecisionShadowScope, "authorization" | "spaceId">;

interface BeliefCheckEnvironment {
  readonly BELIEF_CHECK_SHADOW_CONFIG?: string;
  readonly VERCEL_AI_GATEWAY_API_KEY?: string;
  readonly RUNTIME_SIGNING_SECRET?: string;
}

const micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const config = z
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
  adapter?: DecisionAdapter,
): Promise<void> {
  if (env.BELIEF_CHECK_SHADOW_CONFIG === undefined || subjects.length === 0) return;
  const policy = config.parse(JSON.parse(env.BELIEF_CHECK_SHADOW_CONFIG));
  const authorization = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;
  const spaceId = await withClient((client) =>
    withClientTransaction(client, { authorization }, async () => {
      const route = await client.query(
        `SELECT s.space_id FROM clockgrove.streams s
           JOIN clockgrove.timelines t USING (tenant_id, world_id, timeline_id)
          WHERE s.tenant_id = $1 AND s.world_id = $2 AND s.timeline_id = $3
            AND s.partition_id = $4 AND s.stream_id = $5 AND t.kind = 'live'`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId, scope.streamId],
      );
      return (route.rows[0] as { space_id: string } | undefined)?.space_id;
    }),
  );
  if (spaceId === undefined) return;
  const credential = env.VERCEL_AI_GATEWAY_API_KEY;
  if (adapter === undefined && !credential)
    throw new Error("the belief check shadow has no decision route");
  const alias = decisionAlias({
    alias: policy.modelAlias,
    model: policy.model,
    maxCostMicrousd: policy.maxCostMicrousd,
  });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      "vercel-ai-gateway": adapter ?? new AiSdkDecisionAdapter(() => credential),
    },
    budget: new InMemoryModelBudget(() => policy.maxBatchMicrousd),
    accounting: { record: () => undefined },
    safetyIdentifier: modelSafetyIdentifier(env.RUNTIME_SIGNING_SECRET),
    now,
  });
  // Hold no PostgreSQL transaction or connection while awaiting a model response.
  await runBeliefCheckShadow(
    subjects,
    policy,
    (subject) =>
      gatewayShadowDecider(gateway, {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        actorId: subject.objectId,
        principalId: authorization.principalId,
      }),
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
