import {
  type CredentialResolver,
  MODEL_GATEWAYS,
  type ModelGatewayName,
  modelGatewayName,
} from "@clockgrove/model-gateway";

export interface ModelGatewayEnvironment {
  readonly MODEL_GATEWAY?: string;
  readonly VERCEL_AI_GATEWAY_API_KEY?: string;
  readonly OPENROUTER_API_KEY?: string;
}

export interface WorldModelGateway {
  readonly name: ModelGatewayName;
  /** False when `MODEL_GATEWAY` names no gateway: then no key resolves and no model call leaves. */
  readonly known: boolean;
  readonly provider: (typeof MODEL_GATEWAYS)[ModelGatewayName]["provider"];
  readonly credential: (typeof MODEL_GATEWAYS)[ModelGatewayName]["credential"];
  readonly key: string | undefined;
  /** Answers only the chosen gateway's credential reference. */
  readonly credentials: CredentialResolver;
}

/** The gateway serving every runtime model call of this world; unset or blank is `vercel`. */
export function worldModelGateway(env: ModelGatewayEnvironment): WorldModelGateway {
  let name: ModelGatewayName;
  let known = true;
  try {
    name = modelGatewayName(env.MODEL_GATEWAY);
  } catch {
    name = "vercel";
    known = false;
  }
  const { provider, credential } = MODEL_GATEWAYS[name];
  const key = known ? env[credential] || undefined : undefined;
  return {
    name,
    known,
    provider,
    credential,
    key,
    credentials: (reference) => (reference === credential ? key : undefined),
  };
}
