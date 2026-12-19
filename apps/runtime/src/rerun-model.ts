import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type BrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import {
  AiSdkDecisionAdapter,
  AiSdkRouteAdapter,
  type DecisionAdapter,
  decisionAlias,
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
import { now } from "./clock.js";
import { engineGateway } from "./engine-telemetry.js";
import { featureAccounting } from "./model-accounting.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import { moderationShadowPolicy } from "./moderation-shadow.js";
import type { RerunSource } from "./rerun-source.js";
import { wakeTriagePolicy } from "./wake-triage.js";

export interface RerunEnvironment {
  readonly WORLD_MODEL_CONFIG?: string;
  readonly WAKE_TRIAGE_CONFIG?: string;
  readonly MODERATION_SHADOW_CONFIG?: string;
  readonly VERCEL_AI_GATEWAY_API_KEY?: string;
  readonly ANTHROPIC_API_KEY?: string;
  readonly RUNTIME_SIGNING_SECRET?: string;
  readonly rerunDecisionAdapter?: DecisionAdapter;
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

function decisionRoute(source: RerunSource, alias: string, env: RerunEnvironment) {
  if (source.feature !== "decision") return;
  const policy = [
    wakeTriagePolicy(env.WAKE_TRIAGE_CONFIG),
    moderationShadowPolicy(env.MODERATION_SHADOW_CONFIG),
  ].find((p) => p?.modelAlias === alias);
  const model = alias === source.request.alias ? source.model : policy?.model;
  if (!model) return;
  const route = decisionAlias({
    alias,
    model,
    ...(source.request.maxInputBytes === undefined
      ? {}
      : { maxInputBytes: source.request.maxInputBytes }),
    ...(policy?.model === model ? { maxCostMicrousd: policy.maxCostMicrousd } : {}),
  });
  return alias === source.request.alias ? { ...route, policyVersion: source.policyVersion } : route;
}

export async function sampleReruns(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  source: RerunSource,
  input: { count: number; alias?: string | undefined; system?: string | undefined },
  env: RerunEnvironment,
) {
  const alias = input.alias ?? source.request.alias;
  const decision = decisionRoute(source, alias, env);
  const talk =
    source.feature === "talk"
      ? actorModelConfiguration(env.WORLD_MODEL_CONFIG).aliases.find((a) => a.alias === alias)
      : undefined;
  const request =
    source.feature === "talk"
      ? { ...source.request, alias, system: input.system ?? source.request.system }
      : undefined;
  let ceiling: number;
  if (talk && request) {
    const measured = inputTokenBound(
      request,
      z.toJSONSchema(OUTPUT) as Readonly<Record<string, unknown>>,
    );
    // Reserve all configured routes, including any fallback after a billed attempt.
    ceiling = Math.max(
      1,
      Math.ceil(
        talk.routes.reduce(
          (sum, route) => sum + routeCostCeilingMicrousd(talk, route, measured),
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
        ? env.ANTHROPIC_API_KEY
        : reference === "VERCEL_AI_GATEWAY_API_KEY"
          ? env.VERCEL_AI_GATEWAY_API_KEY
          : undefined,
    );
  const held = ceiling * input.count;
  const gateway = engineGateway("rerun", {
    aliases: talk ? [talk] : [],
    adapters: { "vercel-ai-gateway": adapter, anthropic: adapter },
    decisionAliases: decision ? [decision] : [],
    decisionAdapters: {
      "vercel-ai-gateway":
        env.rerunDecisionAdapter ?? new AiSdkDecisionAdapter(() => env.VERCEL_AI_GATEWAY_API_KEY),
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
  let spent = 0;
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
      spent += outcome.record.costMicrousd ?? ceiling;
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
      if (answer) labels.set(answer.label, (labels.get(answer.label) ?? 0) + 1);
      reruns.push({
        alias,
        answer,
        ...(outcome.status === "completed" ? { answers: outcome.answers } : {}),
        model: responseModel ?? model,
        tokens: { inputTokens, outputTokens },
        costMicrousd,
        latencyMs,
      });
      spent += costMicrousd ?? ceiling;
    }
  }
  if (spent !== held && !(await charge(client, scope, spent - held, true)))
    throw new Error("rerun settlement failed");
  return {
    status: "ok",
    original: source.original,
    reruns,
    ...(decision ? { frequencies: Object.fromEntries(labels) } : {}),
  } as const;
}
