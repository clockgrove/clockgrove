import {
  AuthorizationRefusedError,
  crisisReferralPolicy,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type BrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import {
  AiSdkDecisionAdapter,
  AiSdkRouteAdapter,
  aliasesThroughGateway,
  cacheWriteBound,
  type DecisionAdapter,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
  inputTokenBound,
  type ModelAttribution,
  type ModelCallRecord,
  type RouteAdapter,
  routeCostCeilingMicrousd,
  z,
} from "@clockgrove/model-gateway";
import {
  freshTraceId,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";
import { actorModelConfiguration, OUTPUT } from "./actor-model.js";
import { beliefCheckShadowConfig } from "./belief-check-shadow.js";
import { now } from "./clock.js";
import { consolidationPolicies } from "./consolidation.js";
import { engineGateway } from "./engine-telemetry.js";
import { featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import { actorReplyShadowPolicy, moderationShadowPolicy } from "./moderation-shadow.js";
import { POLICY_SHADOW_MODEL } from "./policy-shadow.js";
import type { RerunSource } from "./rerun-source.js";
import { wakeTriagePolicy } from "./wake-triage.js";

export interface RerunEnvironment extends ModelGatewayEnvironment {
  readonly WORLD_PACK_LIMITS?: string;
  readonly WORLD_MODEL_CONFIG?: string;
  readonly WAKE_TRIAGE_CONFIG?: string;
  readonly MODERATION_SHADOW_CONFIG?: string;
  readonly ANTHROPIC_API_KEY?: string;
  readonly RUNTIME_SIGNING_SECRET?: string;
  readonly BELIEF_CHECK_SHADOW_CONFIG?: string;
  readonly CRISIS_REFERRAL_CONFIG?: string;
  readonly ACTOR_REPLY_SHADOW_CONFIG?: string;
  readonly CONSOLIDATION_MODEL?: string;
  readonly RERUN_DECISION_CEILINGS?: string;
  readonly rerunDecisionAdapter?: DecisionAdapter & { readonly maxCostMicrousd: number };
  readonly rerunRouteAdapter?: RouteAdapter;
}

export async function setRerunBudget(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  limitMicrousd: number,
) {
  const { tenantId, worldId, timelineId, spaceId } = scope;
  const result = await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.configure_reruns($1,$2,$3,$4,$5) AS allowed", [
      tenantId,
      worldId,
      timelineId,
      spaceId,
      limitMicrousd,
    ]),
  );
  if (!(result.rows[0] as { allowed: boolean }).allowed)
    throw new AuthorizationRefusedError("rerun budget refused");
  return { status: "ok", limitMicrousd } as const;
}

async function charge(
  client: PostgreSqlClient,
  { tenantId, worldId }: BrowserScope,
  amount: number,
  settling: boolean,
) {
  const authorization = {
    tenantId,
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;
  const result = await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.charge_reruns($1,$2,$3,$4) AS allowed", [
      tenantId,
      worldId,
      amount,
      settling,
    ]),
  );
  return (result.rows[0] as { allowed: boolean }).allowed;
}

function talkMetrics({ attempts, costMicrousd }: ModelCallRecord) {
  const last = attempts.at(-1);
  function tokens(key: "inputTokens" | "outputTokens") {
    const values = attempts.flatMap((a) => a[key] ?? []);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  }
  return {
    model: last?.responseModel ?? last?.model ?? null,
    costMicrousd,
    latencyMs: attempts.length ? attempts.reduce((sum, a) => sum + a.latencyMs, 0) : null,
    tokens: { inputTokens: tokens("inputTokens"), outputTokens: tokens("outputTokens") },
  };
}

async function alternateModel(
  client: PostgreSqlClient,
  scope: BrowserScope,
  alias: string,
  env: RerunEnvironment,
) {
  const policy = [
    wakeTriagePolicy(env.WAKE_TRIAGE_CONFIG),
    moderationShadowPolicy(env.MODERATION_SHADOW_CONFIG),
    actorReplyShadowPolicy(env.ACTOR_REPLY_SHADOW_CONFIG),
    crisisReferralPolicy(env.CRISIS_REFERRAL_CONFIG),
    env.BELIEF_CHECK_SHADOW_CONFIG === undefined
      ? undefined
      : beliefCheckShadowConfig.parse(JSON.parse(env.BELIEF_CHECK_SHADOW_CONFIG)),
    { modelAlias: "policy.shadow", model: POLICY_SHADOW_MODEL },
  ].find((p) => p?.modelAlias === alias);
  if (policy) return policy.model;
  if (
    env.CONSOLIDATION_MODEL &&
    (await consolidationPolicies(client, scope))?.policy.modelAlias === alias
  )
    return env.CONSOLIDATION_MODEL;
  return undefined;
}

async function decisionRoute(
  client: PostgreSqlClient,
  scope: BrowserScope,
  source: RerunSource,
  alias: string,
  env: RerunEnvironment,
  consolidationAlias: string | undefined,
) {
  if (source.feature !== "decision") return;
  const model =
    alias === source.request.alias
      ? source.model
      : alias === consolidationAlias
        ? env.CONSOLIDATION_MODEL
        : await alternateModel(client, scope, alias, env);
  if (!model) return;
  // A play policy's reservation can be lower than the provider's bill. Only a
  // guaranteed per-call tariff or an adapter's own bound admits a preview.
  const maxCostMicrousd =
    env.rerunDecisionAdapter === undefined
      ? z
          .record(z.string(), z.number().int().positive())
          .parse(JSON.parse(env.RERUN_DECISION_CEILINGS ?? "{}"))[model]
      : env.rerunDecisionAdapter.maxCostMicrousd;
  if (!maxCostMicrousd || !Number.isSafeInteger(maxCostMicrousd) || maxCostMicrousd < 1) return;
  const route = decisionAliasThroughGateway(
    decisionAlias({
      provider: env.rerunDecisionAdapter?.scripted ? "scripted" : "vercel-ai-gateway",
      alias,
      model,
      ...(source.request.maxInputBytes === undefined
        ? {}
        : { maxInputBytes: source.request.maxInputBytes }),
      maxCostMicrousd,
    }),
    worldModelGateway(env).name,
  );
  return alias === source.request.alias ? { ...route, policyVersion: source.policyVersion } : route;
}

export async function sampleReruns(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  source: RerunSource,
  input: {
    count: number;
    alias?: string | undefined;
    system?: string | undefined;
    consolidationAlias?: string | undefined;
  },
  env: RerunEnvironment,
) {
  const alias = input.alias ?? source.request.alias;
  const decision = await decisionRoute(client, scope, source, alias, env, input.consolidationAlias);
  const choice = worldModelGateway(env);
  const talk =
    source.feature === "talk"
      ? aliasesThroughGateway(
          actorModelConfiguration(env.WORLD_MODEL_CONFIG).aliases,
          choice.name,
        ).find((a) => a.alias === alias)
      : undefined;
  const request =
    source.feature === "talk"
      ? {
          ...source.request,
          alias,
          system: input.system ?? source.request.system,
          // A replacement system has no recorded scene boundary.
          messages:
            input.system === undefined
              ? source.request.messages
              : source.request.messages.map(({ role, text }) => ({ role, text })),
        }
      : undefined;
  let ceiling: number;
  if (talk && request) {
    const schema = z.toJSONSchema(OUTPUT) as Readonly<Record<string, unknown>>;
    const measured = inputTokenBound(request, schema);
    const writes = cacheWriteBound(request, schema);
    // Reserve all configured routes, including any fallback after a billed attempt.
    ceiling = Math.max(
      1,
      Math.ceil(
        talk.routes.reduce(
          (sum, route) => sum + routeCostCeilingMicrousd(talk, route, measured, writes),
          0,
        ),
      ),
    );
  } else if (decision) ceiling = decision.maxCostMicrousd;
  else return { status: "unavailable" } as const;

  const adapter =
    env.rerunRouteAdapter ??
    new AiSdkRouteAdapter((reference) =>
      reference === "ANTHROPIC_API_KEY"
        ? choice.name === "vercel"
          ? env.ANTHROPIC_API_KEY
          : undefined
        : choice.credentials(reference),
    );
  const held = ceiling * input.count;
  const gateway = engineGateway("rerun", {
    aliases: talk ? [talk] : [],
    adapters:
      choice.name === "vercel"
        ? { "vercel-ai-gateway": adapter, anthropic: adapter }
        : { [choice.provider]: adapter },
    decisionAliases: decision ? [decision] : [],
    decisionAdapters: {
      [decision?.route.provider ?? choice.provider]:
        env.rerunDecisionAdapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => held),
    accounting: featureAccounting((operation) => operation(client), scope, "rerun"),
    safetyIdentifier: modelSafetyIdentifier(env.RUNTIME_SIGNING_SECRET),
    now,
  });
  if (!Number.isSafeInteger(held) || !(await charge(client, scope, held, false)))
    return { status: "budget_refused" } as const;

  const attribution: ModelAttribution = {
    traceId: freshTraceId(),
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    principalId: authorization.principalId,
    actorId: null,
    audience: { kind: "space", id: scope.spaceId },
  };
  const reruns = [];
  const labels = new Map<string, number>();
  const named = new Map<string, Map<string, number>>();
  let spent = 0;
  function settleSample(cost: number | null) {
    if (cost !== null && (!Number.isSafeInteger(cost) || cost < 0 || cost > ceiling))
      throw new Error("rerun provider violated its cost bound");
    spent += cost ?? ceiling;
  }
  for (let index = 0; index < input.count; index++) {
    const callId = crypto.randomUUID();
    if (request) {
      const outcome = await gateway.generateObject({
        ...request,
        callId,
        attribution,
        schema: OUTPUT,
      });
      reruns.push({
        alias,
        answer: outcome.status === "completed" ? outcome.value : null,
        ...talkMetrics(outcome.record),
      });
      settleSample(outcome.record.costMicrousd);
    } else if (source.feature === "decision") {
      const question = source.request.question;
      const outcome = await gateway.decide({
        ...source.request,
        alias,
        callId,
        attribution,
        question:
          input.system === undefined ? question : { ...question, instructions: input.system },
      });
      const { model, responseModel, inputTokens, outputTokens, costMicrousd, latencyMs } =
        outcome.record;
      const answer = outcome.status === "completed" ? outcome.value : null;
      if (outcome.status === "completed") {
        const { label } = outcome.value;
        labels.set(label, (labels.get(label) ?? 0) + 1);
        for (const [name, result] of Object.entries(outcome.answers ?? {})) {
          const counts = named.get(name) ?? new Map<string, number>();
          counts.set(result.label, (counts.get(result.label) ?? 0) + 1);
          named.set(name, counts);
        }
      }
      reruns.push({
        alias,
        answer,
        ...(outcome.status === "completed" ? { answers: outcome.answers } : {}),
        model: responseModel ?? model,
        tokens: { inputTokens, outputTokens },
        costMicrousd,
        latencyMs,
      });
      settleSample(costMicrousd);
    }
  }
  if (spent !== held && !(await charge(client, scope, spent - held, true)))
    throw new Error("rerun settlement failed");
  return {
    status: "ok",
    original: source.original,
    reruns,
    ...(decision
      ? {
          frequencies: Object.fromEntries(labels),
          namedFrequencies: Object.fromEntries(
            Array.from(named, ([name, counts]) => [name, Object.fromEntries(counts)]),
          ),
        }
      : {}),
  } as const;
}
