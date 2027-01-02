import type { PersonalDetailsPolicy, ShadowDecider } from "@clockgrove/application";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
  type ModelGateway,
} from "@clockgrove/model-gateway";
import { now } from "./clock.js";
import { gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import {
  type FeatureCallEntry,
  type FeatureConnection,
  featureAccounting,
} from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import { playWait } from "./play-metrics.js";
import type { RuntimeScope } from "./types.js";

/**
 * The personal-details judge for one caller's text, or undefined without the world gateway's key.
 * It reuses the moderation judge's policy; the door asks usage admission before each call.
 */
export function personalDetailsDecider(
  environment: ModelGatewayEnvironment & { readonly RUNTIME_SIGNING_SECRET?: string },
  policy: PersonalDetailsPolicy,
  scope: RuntimeScope,
  attribution: { readonly principalId: string; readonly personaId?: string },
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  defer?: (write: () => Promise<void>, entry: FeatureCallEntry) => void,
  feature: "personal-details" | "speech-crisis-referral" = "personal-details",
): ShadowDecider | undefined {
  const choice = worldModelGateway(environment);
  if (!adapter && !choice.key) return undefined;
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    }),
    choice.name,
  );
  const gateway = engineGateway(feature, {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => policy.maxCostMicrousd),
    accounting: featureAccounting(connect, scope, feature, defer),
    safetyIdentifier: modelSafetyIdentifier(environment.RUNTIME_SIGNING_SECRET),
    now,
  });
  // The call is for the space the text is sent in, not an actor; the shadow adapter only takes an
  // actor's attribution, so the space's replaces it on the way to the gateway.
  const spaceGateway: Pick<ModelGateway, "decide"> = {
    decide: (request) =>
      playWait("modelMs", () =>
        gateway.decide({
          ...request,
          attribution: {
            ...request.attribution,
            actorId: null,
            audience: { kind: "space", id: scope.spaceId },
          },
        }),
      ),
  };
  return gatewayShadowDecider(spaceGateway, {
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    actorId: "",
    principalId: attribution.principalId,
    ...(attribution.personaId === undefined ? {} : { personaId: attribution.personaId }),
  });
}
