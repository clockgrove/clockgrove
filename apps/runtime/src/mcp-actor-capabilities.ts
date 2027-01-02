import {
  type ActivationAddress,
  type ActorCommandPolicy,
  actorCommandPolicyOf,
  CAPABILITY_REGISTRY,
  ConversationRefusedError,
  type McpCapabilityBinding,
  type McpRegistryContext,
  type McpRegistryInstallation,
  type RuntimeAuthorizationContext,
  resolveMcpCapabilityRegistry,
} from "@clockgrove/application";
import {
  PostgreSqlActivations,
  type PostgreSqlClient,
  PostgreSqlWorldAuthorizationReader,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { now } from "./clock.js";

/**
 * The world's own declaration of the commands its actors may propose (issue 359), read from the
 * installed pack's policies under the member's row security. Undefined when the pack has none.
 */
export async function readActorCommandPolicy(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly tenantId: string; readonly worldId: string },
): Promise<ActorCommandPolicy | undefined> {
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    authorization,
    scope as Parameters<PostgreSqlWorldOwnerReader["installedResources"]>[1],
    "policies",
  );
  return actorCommandPolicyOf(
    installed.resources.map((resource) => decodeResource(resource.content, resource.path)),
  );
}

/** Fresh canonical admission for a new actor use; no credentials, network or remote executor. */
export function readActorMcpCapabilities(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  context: McpRegistryContext,
) {
  authorization = structuredClone(authorization);
  context = structuredClone(context);
  if (authorization.tenantId !== context.tenantId) throw new Error("MCP actor context unavailable");
  return withClientTransaction(client, { authorization }, async () => {
    const result = await client.query(
      // Undo archives the session. Distinguish it from an unavailable grant before admission.
      `SELECT CASE WHEN NOT clockgrove.conversation_taken_back($1,$3,$5)
                   THEN clockgrove.actor_mcp_admission($1,$2,$3,$4,$5) END AS admission`,
      [context.tenantId, context.worldId, context.timelineId, context.actorId, context.sessionId],
    );
    const admission = (
      result.rows[0] as {
        admission: null | {
          revision: string;
          installations: McpRegistryInstallation[];
          bindings: McpCapabilityBinding[];
        };
      }
    ).admission;
    if (admission === null) throw new ConversationRefusedError("conversation_not_active");
    const revision = Number(admission.revision);
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw new Error("MCP capability revision unavailable");
    return {
      ...resolveMcpCapabilityRegistry(admission.installations, admission.bindings, context, now),
      revision,
    };
  });
}

/** Hosted admission stays internal until the deployed private-egress receipt is accepted. */
export async function resolveActorCapabilities(
  providerEnvironment: string | undefined,
  runtimeGrants: readonly string[],
  loadCanonical: () => ReturnType<typeof readActorMcpCapabilities>,
  /** The world's actor-command declaration (issue 359); without one, no `world.command` grant. */
  actorCommands?: ActorCommandPolicy,
  actorId?: string,
): ReturnType<typeof readActorMcpCapabilities> {
  if (providerEnvironment !== "local")
    return {
      registry: CAPABILITY_REGISTRY,
      grants: CAPABILITY_REGISTRY.grantsFor(runtimeGrants, actorCommands, actorId),
      revision: 0,
    };
  return loadCanonical();
}

/** Resolve the configured registry and current actor-specific revocations under the member's identity. */
export async function scopedActorCapabilities(
  client: PostgreSqlClient,
  providerEnvironment: string | undefined,
  address: ActivationAddress,
  sessionId: string,
  runtimeGrants: readonly string[],
  actorCommands: ActorCommandPolicy | undefined,
  reconcile?: (revision: number) => Promise<unknown>,
) {
  const { scope, actorId, participant } = address;
  const admitted = await resolveActorCapabilities(
    providerEnvironment,
    runtimeGrants,
    () =>
      readActorMcpCapabilities(client, participant, {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        timelineId: scope.timelineId,
        actorId,
        sessionId,
        runtimeGrants,
        ...(actorCommands ? { actorCommands } : {}),
      }),
    actorCommands,
    actorId,
  );
  await reconcile?.(admitted.revision);
  const revoked = await new PostgreSqlActivations(client).revokedCapabilities(address);
  return revoked.reduce((grants, name) => grants.revoke(name), admitted.grants);
}

/**
 * What a resident may do for a shared guest: only the world commands its pack declares. A member's
 * schedules, subscriptions, documents, research and remote tools are not a passing guest's to spend.
 */
export async function guestActorCapabilities(
  client: PostgreSqlClient,
  address: ActivationAddress,
  runtimeGrants: readonly string[],
  actorCommands: ActorCommandPolicy | undefined,
) {
  const grants = CAPABILITY_REGISTRY.grantsFor(runtimeGrants, actorCommands, address.actorId);
  const withheld = grants.available().filter((name) => name !== "world.command");
  const revoked = await new PostgreSqlActivations(client).revokedCapabilities(address);
  return [...withheld, ...revoked].reduce((held, name) => held.revoke(name), grants);
}

/** Recheck a recorded participant for a world-owned consolidation job in fresh, member-scoped reads. */
export async function currentWakeCapabilities(
  client: PostgreSqlClient,
  providerEnvironment: string | undefined,
  scope: ActivationAddress["scope"],
  actorId: string,
  sessionId: string,
  principalId: ActivationAddress["participant"]["principalId"],
): Promise<readonly string[] | undefined> {
  const authority = await new PostgreSqlWorldAuthorizationReader(client).resolveWorld(
    principalId,
    scope,
    undefined,
    "conversation",
  );
  if (
    !authority ||
    authority.banned ||
    authority.principalId !== principalId ||
    !authority.privacyCeiling.allowedCategories.includes("conversation")
  )
    return undefined;
  const participant = {
    tenantId: scope.tenantId,
    principalId,
    personaId: authority.personaId,
    privacyCeiling: authority.privacyCeiling,
  };
  const allowed = await withClientTransaction(
    client,
    { authorization: participant, begin: "BEGIN READ ONLY" },
    () =>
      client.query(
        `SELECT 1 FROM clockgrove.conversation_sessions s JOIN clockgrove.conversation_participants p USING(tenant_id,session_id)
      WHERE (s.tenant_id,s.world_id,s.timeline_id,s.space_id,s.actor_id,s.session_id,p.principal_id,p.persona_id)=($1,$2,$3,$4,$5,$6,$7,$8)
        AND s.state<>'deleted' AND clockgrove.runtime_conversation_participant($1,$6)`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          actorId,
          sessionId,
          principalId,
          participant.personaId,
        ],
      ),
  );
  if (allowed.rows.length !== 1) return undefined;
  const commands = await readActorCommandPolicy(client, participant, scope);
  return (
    await scopedActorCapabilities(
      client,
      providerEnvironment,
      { scope, actorId, participant },
      sessionId,
      authority.grants.map(String),
      commands,
    )
  ).available();
}
