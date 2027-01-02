import type { ModelAliasDefinition, ModelRoute } from "./aliases.js";
import type { DecisionAliasDefinition } from "./decision.js";

/**
 * The model gateways an operator may choose. Both name models `vendor/model`, so a route moves
 * between them with its model id and price unchanged. Adding a gateway means one entry here plus
 * one adapter branch in `ai-sdk.ts`.
 */
export const MODEL_GATEWAYS = Object.freeze({
  vercel: Object.freeze({
    provider: "vercel-ai-gateway",
    credential: "VERCEL_AI_GATEWAY_API_KEY",
    label: "Vercel AI Gateway",
  }),
  openrouter: Object.freeze({
    provider: "openrouter",
    credential: "OPENROUTER_API_KEY",
    label: "OpenRouter",
  }),
} as const);

export type ModelGatewayName = keyof typeof MODEL_GATEWAYS;

export const MODEL_GATEWAY_NAMES: readonly ModelGatewayName[] = Object.freeze(
  Object.keys(MODEL_GATEWAYS) as ModelGatewayName[],
);

/** The gateway a configured value names; absent or blank is the default, `vercel`. */
export function modelGatewayName(value: string | undefined): ModelGatewayName {
  const name = value?.trim() ?? "";
  if (name === "") return "vercel";
  if (Object.hasOwn(MODEL_GATEWAYS, name)) return name as ModelGatewayName;
  const shown = JSON.stringify(name.length > 64 ? `${name.slice(0, 64)}…` : name);
  throw new Error(`unknown model gateway ${shown}: choose ${MODEL_GATEWAY_NAMES.join(" or ")}`);
}

/**
 * The alias routes as the chosen gateway serves them: a Vercel AI Gateway route is moved to that
 * gateway, a scripted route or one already on the chosen gateway is kept, and any other route is
 * dropped so no call leaves the gateway. An alias left with no route is dropped too: it is then
 * an unknown alias, refused before any budget is reserved.
 */
export function aliasesThroughGateway(
  aliases: readonly ModelAliasDefinition[],
  name: ModelGatewayName,
): readonly ModelAliasDefinition[] {
  if (name === "vercel") return aliases;
  return aliases.flatMap((alias) => {
    const routes = alias.routes.flatMap((route) => {
      const moved = routeThroughGateway(route, name);
      return moved === undefined ? [] : [moved];
    });
    return routes.length === 0 ? [] : [{ ...alias, routes }];
  });
}

/** A decision alias's route as the chosen gateway serves it; a scripted route is kept. */
export function decisionAliasThroughGateway(
  alias: DecisionAliasDefinition,
  name: ModelGatewayName,
): DecisionAliasDefinition {
  if (name === "vercel") return alias;
  const route = routeThroughGateway(alias.route, name);
  if (route === undefined)
    throw new Error(
      `decision alias ${JSON.stringify(alias.alias)} has no route through ${MODEL_GATEWAYS[name].label}`,
    );
  return { ...alias, route };
}

/**
 * A scripted route is kept as configured. A route already on the chosen gateway, or a Vercel AI
 * Gateway route moved to it with its model and price, never keeps an endpoint override: the
 * chosen gateway's key must reach only that gateway's own endpoint.
 */
function routeThroughGateway(route: ModelRoute, name: ModelGatewayName): ModelRoute | undefined {
  const { provider, credential } = MODEL_GATEWAYS[name];
  if (route.provider === "scripted") return route;
  const { baseURL: _configuredEndpoint, ...moved } = route;
  if (route.provider === provider) return { ...moved, credential };
  if (route.provider !== MODEL_GATEWAYS.vercel.provider) return undefined;
  const prefix = `${MODEL_GATEWAYS.vercel.provider}/`;
  return {
    ...moved,
    id: route.id.startsWith(prefix)
      ? `${provider}/${route.id.slice(prefix.length)}`
      : `${provider}/${route.model}`,
    provider,
    credential,
  };
}
