import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  aliasesThroughGateway,
  type ModelAliasDefinition,
  type ModelGateway,
  planVisitorRefereeCall,
  type VisitorRefereeRequest,
} from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  type RefereeVisitor,
  reserveRefereeModelCallResult,
} from "@clockgrove/persistence";
import { type ActorModelKeys, actorGateway, actorModelConfiguration } from "./actor-model.js";
import { worldModelGateway } from "./model-gateway-choice.js";

interface ScriptedRefusal {
  readonly code: "referee-off" | "referee-budget" | "referee-unavailable";
  readonly reason: string;
}

interface RefereeModel {
  readonly gateway: ModelGateway | ((action: string) => ModelGateway | ScriptedRefusal | undefined);
  readonly alias: ModelAliasDefinition;
}

let localReferee: RefereeModel | undefined;

/** Installed only by the local worker entry, before it starts handling calls. */
export function installLocalReferee(model: RefereeModel) {
  localReferee = model;
}

export function refereeModel(keys: ActorModelKeys): RefereeModel | undefined {
  if (localReferee) return localReferee;
  const gateway = actorGateway(keys);
  if (!gateway) return undefined;
  const configuration = actorModelConfiguration(keys.WORLD_MODEL_CONFIG);
  const choice = worldModelGateway(keys);
  const alias = aliasesThroughGateway(configuration.aliases, choice.name).find(
    (item) => item.alias === configuration.alias,
  );
  const primary = alias?.routes[0];
  if (!alias || !primary) return undefined;
  // A referee call cannot fall back to another route with a different credential.
  if (
    (primary.provider === choice.provider &&
      primary.credential === choice.credential &&
      choice.key) ||
    (choice.name === "vercel" &&
      primary.provider === "anthropic" &&
      primary.credential === "ANTHROPIC_API_KEY" &&
      keys.ANTHROPIC_API_KEY)
  )
    return { gateway, alias };
  return undefined;
}

/** The command owner supplies the prepared request and a separate reservation client. */
export async function dispatchVisitorReferee(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  visitor: RefereeVisitor & { readonly anchor?: string },
  prepared: {
    readonly request: VisitorRefereeRequest;
    readonly timelineId: string;
    readonly partitionId: string;
  },
  model: RefereeModel | undefined,
  signal?: AbortSignal,
) {
  const { request } = prepared;
  if (
    authorization.tenantId !== request.tenantId ||
    authorization.principalId !== request.principalId ||
    visitor.worldId !== request.worldId ||
    visitor.timelineId !== prepared.timelineId ||
    visitor.partitionId !== prepared.partitionId ||
    // Membership belongs to the routed partition. The visitor can move among its pack spaces.
    (visitor.anchor ?? visitor.spaceId) !== request.spaceId ||
    visitor.personaId !== request.personaId
  )
    return { ok: false, reason: "This action is outside your current visit." } as const;
  const gateway =
    typeof model?.gateway === "function" ? model.gateway(request.action) : model?.gateway;
  if (gateway && "code" in gateway) return { ok: false, ...gateway } as const;
  const call = model && gateway && planVisitorRefereeCall(gateway, model.alias, request);
  if (!call) return { ok: false, reason: "The referee is unavailable for this action." } as const;
  // As for actor steps, count even a free route against the owner's limit.
  const ceiling = Math.max(1, Math.ceil(call.ceilingMicrousd));
  const code = await reserveRefereeModelCallResult(client, authorization, visitor, ceiling);
  if (code === "referee-off")
    return { ok: false, code, reason: "The referee is off for this game." } as const;
  if (code === "referee-budget")
    return { ok: false, code, reason: "The referee has no budget left for this action." } as const;
  if (code !== "admitted")
    return { ok: false, reason: "The referee is unavailable for this action." } as const;
  return { ok: true, reply: await call.send(signal) } as const;
}
