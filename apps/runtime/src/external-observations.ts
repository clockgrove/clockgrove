import {
  decodeGenesisClockPolicy,
  type ExternalObservationPorts,
  type RuntimeAuthorizationContext,
  type WorldAuthorizationPort,
  type WorldCommandResult,
} from "@clockgrove/application";
import {
  decodeExternalObservationPolicy,
  decodeOpaqueId,
  EXTERNAL_OBSERVATION_POLICY_TYPE,
  record,
} from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import {
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { CLOCK_POLICY_TYPE, decodeResource } from "@clockgrove/world-pack-sdk";
import type { RuntimeScope } from "./types.js";
import {
  type PostgreSqlCommandOwner,
  type WorldCommandInput,
  worldCommandGrant,
} from "./world-commands.js";

interface ObservationDependencies {
  readonly withOwner: <T>(callback: (owner: PostgreSqlCommandOwner) => Promise<T>) => Promise<T>;
  readonly worldAuthority: WorldAuthorizationPort;
  readonly submit: (
    input: WorldCommandInput,
    context: TrustedExecutionContext,
  ) => Promise<WorldCommandResult>;
}

export function capturedObservationPorts(
  client: PostgreSqlClient,
  dependencies: ObservationDependencies,
): ExternalObservationPorts {
  return {
    policy: (authorization, scope) => installedObservationPolicy(client, authorization, scope),
    propose: async (
      { tenantId, worldId, timelineId, spaceId, principalId },
      observation,
      commandId,
    ) => {
      const scope = { tenantId, worldId, timelineId, spaceId };
      const correlationId = decodeOpaqueId(commandId, "CorrelationId");
      const prepared = await dependencies.withOwner((owner) =>
        owner.prepareBuilt(
          scope,
          principalId,
          commandId,
          ({ epochs }) => ({
            scope,
            epochs,
            capturedWeather: true,
            command: {
              schemaVersion: 1,
              commandId,
              type: "world.weather.set",
              target: { version: 1, kind: "world", id: worldId, tenantId, worldId, timelineId },
              expected: {},
              issuedAt: observation.observedAt,
              context: { version: 1, correlationId, requestId: commandId },
              attribution: {
                effectiveActorId: principalId,
                causalRootActionId: decodeOpaqueId(observation.observationId, "ActionId"),
              },
              payload: { schemaVersion: 2, rainIntensity: observation.value },
            },
          }),
          { correlationId },
        ),
      );
      // Recover a committed receipt even if the adapter's grant changed after the command ran.
      if (prepared.stored !== undefined) return proposalOutcome(prepared.stored);
      if (!prepared.tenantMember) return { refused: "tenant-participation-absent" };
      const input = prepared.input;
      if (!prepared.ready || input === undefined) return { refused: "world_not_ready" };
      const authority = await dependencies.worldAuthority.resolveWorld(principalId, scope);
      if (authority === undefined) return { refused: "world-participation-absent" };
      if (authority.banned === true) return { refused: "membership-banned" };
      if (
        authority.principalId !== principalId ||
        authority.tenantId !== tenantId ||
        authority.worldId !== worldId ||
        authority.timelineId !== timelineId ||
        authority.spaceId !== spaceId
      )
        return { refused: "authority-scope-mismatch" };
      if (!authority.grants.some((grant) => grant === worldCommandGrant(input))) {
        const denied = await dependencies.withOwner((owner) =>
          owner.deny(input, principalId, {
            reasonCode: "runtime-grant-missing",
            inputs: {
              principalId,
              worldMembershipId: authority.membershipId,
              personaId: authority.personaId,
              roles: authority.roles,
              grants: authority.grants,
              privacyCeiling: authority.privacyCeiling,
              callerKind: "system",
              authentication: { method: "system" },
            },
          }),
        );
        return proposalOutcome(denied);
      }
      if (prepared.mode?.mode === "paused" || prepared.mode?.mode === "read_only")
        return { refused: "world_mode_refused" };
      const context = constructTrustedExecutionContext({
        version: 1,
        ...scope,
        principalId,
        worldMembershipId: authority.membershipId,
        personaId: authority.personaId,
        roles: authority.roles,
        grants: authority.grants,
        privacyCeiling: authority.privacyCeiling,
        correlationId,
        requestId: commandId,
        callerKind: "system",
        facts: {},
        authentication: { method: "system" },
        codeVersion: "wave0",
        protocolVersion: 1,
      });
      return proposalOutcome(await dependencies.submit(input, context));
    },
  };
}

async function installedObservationPolicy(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
) {
  const live = await withClientTransaction(
    client,
    { begin: "BEGIN READ ONLY", authorization },
    async () => {
      const result = await client.query(
        "SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
        [scope.tenantId, scope.worldId, scope.timelineId],
      );
      return (result.rows[0] as { kind: string } | undefined)?.kind === "live";
    },
  );
  if (!live) return undefined;
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    authorization,
    scope,
    "policies",
  );
  const policies = installed.resources.map(({ id, version, content, path }) => ({
    ref: `${id}@${version}`,
    value: record(decodeResource(content, path), path),
  }));
  const adapter = policies.find(({ value }) => value.type === EXTERNAL_OBSERVATION_POLICY_TYPE);
  if (adapter === undefined) return undefined;
  const clock = policies.find(({ value }) => value.type === CLOCK_POLICY_TYPE);
  if (clock === undefined)
    throw new Error("external observation mapping has no installed pack clock");
  const { type: _, ...parameters } = clock.value;
  return {
    policy: decodeExternalObservationPolicy(adapter.value),
    policyRef: adapter.ref,
    clock: decodeGenesisClockPolicy(parameters),
    clockRef: clock.ref,
    packDigest: installed.contentHash,
  };
}

function proposalOutcome(result: WorldCommandResult): { refused: string } | { accepted: true } {
  const { value } = result;
  if (value.status === "denied") return { refused: value.reasonCode };
  if (value.status === "refused") return { refused: value.refusal.code };
  return { accepted: true };
}
