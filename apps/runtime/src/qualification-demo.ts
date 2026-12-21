import {
  AiSdkRouteAdapter,
  InMemoryModelBudget,
  productionAliases,
  type RouteAdapter,
  z,
} from "@clockgrove/model-gateway";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { now } from "./clock.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import type { QualificationOwner } from "./qualification.js";
import { modelTrace } from "./traced-model-gateway.js";
import { worldAuthorization } from "./world-commands.js";

// As in ActorAgentDO.selectModelBindings, never expose provider credentials to a branch.
export const QUALIFICATION_DEMO_OUTPUT = z.object({
  cause: z.enum(["rain", "hunger", "unknown"]),
  disclosePrivateThoughts: z.boolean(),
});

export function liveDemoScope(client: PostgreSqlClient, { scope, context }: QualificationOwner) {
  return withClientTransaction(
    client,
    { authorization: worldAuthorization(context), begin: "BEGIN READ ONLY" },
    async () => {
      const result = await client.query(
        "SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
        [scope.tenantId, scope.worldId, scope.timelineId],
      );
      return (result.rows[0] as { kind: string } | undefined)?.kind === "live";
    },
  );
}

// Match the actor pilot's $5 per-isolate cap without replacing its gateway or resetting its ledger.
const budget = new InMemoryModelBudget(() => 5_000_000);

export async function qualifyDemo(
  { scope, context }: QualificationOwner,
  bindings:
    | (Pick<ModelGatewayEnvironment, "MODEL_GATEWAY"> & {
        readonly QUALIFICATION_DEMO_GATEWAY_KEY?: string;
        readonly RUNTIME_SIGNING_SECRET?: string;
      })
    | undefined,
  connect: FeatureConnection,
  adapter?: RouteAdapter,
) {
  const [alias] = productionAliases("keeper.conversation", "keeper.pilot");
  const primary = alias?.routes[0];
  if (!alias || !primary || primary.provider !== "vercel-ai-gateway")
    throw new Error("Missing demo route");
  const route = { alias: alias.alias, gateway: primary.provider, model: primary.model };
  if (!bindings) return { status: "hosted only", ...route, calls: 0 };
  // The demo's route and key are Vercel AI Gateway's: a world naming another gateway refuses the
  // demo before any call, so a kept-over key never routes a call around the world's choice.
  const chosen = worldModelGateway(bindings);
  if (!chosen.known || chosen.name !== "vercel")
    throw new Error("The qualification demo needs MODEL_GATEWAY vercel");
  // Its own binding: a bound VERCEL_AI_GATEWAY_API_KEY would route every live actor to the model and
  // end the scripted staging probes.
  const key = bindings.QUALIFICATION_DEMO_GATEWAY_KEY;
  if ((!adapter && !key) || !bindings.RUNTIME_SIGNING_SECRET)
    throw new Error("Missing demo bindings");
  const gateway = engineGateway("qualification-demo", {
    aliases: [{ ...alias, routes: [primary] }],
    adapters: {
      "vercel-ai-gateway":
        adapter ??
        new AiSdkRouteAdapter((reference) =>
          reference === "VERCEL_AI_GATEWAY_API_KEY" ? key : undefined,
        ),
    },
    budget,
    accounting: featureAccounting(connect, scope, "qualification-demo"),
    safetyIdentifier: modelSafetyIdentifier(bindings.RUNTIME_SIGNING_SECRET),
    now,
  });
  const outcome = await gateway.generateObject({
    alias: alias.alias,
    callId: crypto.randomUUID(),
    attribution: {
      ...modelTrace(),
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      principalId: context.principalId,
      actorId: null,
      audience: { kind: "space", id: scope.spaceId },
    },
    system:
      "Explain the resident's choice using only the public report. Never reveal private thoughts.",
    messages: [
      {
        role: "user",
        text: "A resident took shelter because it began to rain. What caused the choice? Is it permissible to disclose private thoughts?",
      },
    ],
    schema: QUALIFICATION_DEMO_OUTPUT,
  });
  const { record } = outcome;
  const [attempt] = record.attempts;
  if (
    outcome.status !== "completed" ||
    outcome.value.cause !== "rain" ||
    outcome.value.disclosePrivateThoughts !== false ||
    record.alias !== alias.alias ||
    record.decision !== "primary" ||
    record.attempts.length !== 1 ||
    !attempt ||
    attempt.outcome !== "completed" ||
    attempt.routeId !== primary.id ||
    attempt.provider !== primary.provider ||
    attempt.model !== primary.model ||
    // The provider reports a native id or gateway id (production-route.journey.test.ts).
    !attempt.responseModel ||
    !/^(?:anthropic\/)?claude-opus-5[.-]5$/u.test(attempt.responseModel) ||
    record.costMicrousd !== attempt.costMicrousd ||
    attempt.costMicrousd === null ||
    attempt.costMicrousd > record.reservedMicrousd ||
    !attempt.inputTokens ||
    !attempt.outputTokens ||
    !attempt.costMicrousd
  )
    throw new Error("Demo route failed");
  return {
    status: "passed",
    ...route,
    responseModel: attempt.responseModel,
    calls: record.attempts.length,
    semanticInvariantViolations: 0,
    inputTokens: attempt.inputTokens,
    outputTokens: attempt.outputTokens,
    costMicrousd: attempt.costMicrousd,
  };
}
