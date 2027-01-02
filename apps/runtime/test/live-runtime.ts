import { InMemoryRuntimeLogger } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { vi } from "vitest";
import { createTestIssuer } from "../local/test-issuer.js";
import { type DurableObjectState, SpaceDO } from "../src/cloudflare-adapters.js";
import entry, {
  injectRuntimeComposition,
  type RuntimeEnvironment,
  submitOwnedWorldCommand,
} from "../src/cloudflare-entry.js";
import type { RuntimeScope } from "../src/types.js";
import { testPlayerCaller } from "./trusted-context.js";
import {
  advanceCommand,
  connectionString,
  type DatabaseFixture,
  type ProvisionedPartition,
  type truthOf,
} from "./world-fixture.js";

/**
 * The deployed Worker over a provisioned world, in this process: requests come in at its entry, and
 * each place's owner is a `SpaceDO` of its own, with its storage in memory.
 */
export async function liveRuntime({
  environment,
  provisioned,
  scopeOf,
  sql,
}: Pick<DatabaseFixture, "environment"> & {
  readonly provisioned: ProvisionedPartition;
  readonly scopeOf: (spaceId: string) => RuntimeScope;
  readonly sql: ReturnType<typeof truthOf>;
}) {
  const issuer = await createTestIssuer();
  const principalId: string = provisioned.authorization.principalId;
  const privacyCeiling = {
    version: 1 as const,
    allowedCategories: ["public_scene", "operator_evidence"] as const,
  };
  // What the one principal of the world is in each room they have a membership of.
  const members = new Map<string, ReturnType<typeof memberOf>>();
  const running: Promise<unknown>[] = [];
  const owners = new Map<string, SpaceDO>();
  const queue = { send: async () => undefined, sendBatch: async () => undefined };
  const env = {
    HYPERDRIVE: { connectionString: connectionString(environment) },
    TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
    RUNTIME_SIGNING_SECRET: "a-secret-of-this-test-and-no-other",
    PROVIDER_ENVIRONMENT: "ci",
    ...{ WORLD_REACTIONS_QUEUE: queue, COGNITIVE_INDEXING_QUEUE: queue },
    SPACE_DO: {
      idFromName: (name: string) => ({ name, toString: () => name }),
      get: ({ name }: { name: string }) => {
        const owner = owners.get(name) ?? new SpaceDO(ownerState(name, running), env);
        owners.set(name, owner);
        return owner;
      },
    },
  } as unknown as RuntimeEnvironment;
  const memberOf = (name: string, grants: readonly string[], who: string) => ({
    principalId: decodeOpaqueId(who, "PrincipalId"),
    ...{ privacyCeiling, roles: [decodeOpaqueId("member", "RoleId")] },
    membershipId: decodeOpaqueId(`${name}-member`, "WorldMembershipId"),
    personaId: decodeOpaqueId(`${name}-persona`, "WorldPersonaId"),
    grants: grants.map((grant) => decodeOpaqueId(grant, "GrantRef")),
  });
  const logger = new InMemoryRuntimeLogger();
  injectRuntimeComposition(
    () =>
      ({
        logger,
        authentication: {
          mapping: { resolvePrincipal: async () => principalId },
          workspace: {
            resolveWorkspace: async () => ({
              ...{ principalId, tenantId: provisioned.authorization.tenantId },
              ...{ membershipId: "workspace-member", roles: [], grants: [] },
            }),
          },
          world: {
            resolveWorld: async (_: unknown, scope: RuntimeScope) =>
              members.has(scope.spaceId) ? { ...scope, ...members.get(scope.spaceId) } : undefined,
          },
          codeVersion: "test",
          requestMetadata: (id: string) => ({ requestId: id, correlationId: `correlation-${id}` }),
        },
        identityLinks: async () => "identity-places",
        journal: {},
        canonical: {},
      }) as never,
  );
  // An owner asks the network where it runs, which here is nowhere.
  vi.stubGlobal("fetch", async () => new Response(""));
  const token = await issuer.mint("player");
  return {
    logger,
    /** Gives the principal, or `who`, a membership of the one room. */
    async join(
      spaceId: string,
      name: string,
      grants: readonly string[],
      who: string = principalId,
    ): Promise<void> {
      const { tenantId, worldId, timelineId } = scopeOf(spaceId);
      const member = memberOf(name, grants, who);
      members.set(who === principalId ? spaceId : `${who} ${spaceId}`, member);
      await sql(`INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id,
          principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
        VALUES ('${tenantId}', '${worldId}', '${timelineId}', '${spaceId}', '${who}',
          '${member.membershipId}', '${member.personaId}', ARRAY['member'],
          ARRAY['${grants.join("','")}'], '${JSON.stringify(privacyCeiling)}', now())`);
    },
    /** What the Worker answers a request that names the room. */
    async ask(path: string, spaceId: string, body: object): Promise<[number, unknown]> {
      const versioned =
        path === "causal-chain" || path === "commands" ? { schemaVersion: 1 } : { version: 1 };
      const response = await entry.fetch(
        new Request(`http://runtime.test/v1/runtime/${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...versioned, ...scopeOf(spaceId), ...body }),
        }),
        env,
      );
      return [response.status, await response.json()];
    },
    /** A command handed to its place's owner, as the Worker hands on an admitted request. */
    async submit(
      room: string,
      key: string,
      type: string,
      fields: object,
      revision?: bigint,
      who: string = principalId,
    ) {
      const scope = scopeOf(room);
      const { membershipId, ...member } = members.get(
        who === principalId ? room : `${who} ${room}`,
      )!;
      const context = constructTrustedExecutionContext({
        ...{ version: 1, ...scope, ...member, worldMembershipId: membershipId },
        ...{ correlationId: "correlation-live", requestId: "request-live" },
        ...{ codeVersion: "test", protocolVersion: 1, ...testPlayerCaller },
      });
      const command = {
        ...advanceCommand(provisioned.world, key, 0n, revision ?? null),
        ...{ type, payload: { schemaVersion: 1, ...fields } },
      };
      return submitOwnedWorldCommand(
        env,
        { scope, epochs: { routingEpoch: 0n, authorityEpoch: 0n }, command },
        context,
      );
    },
    /** Lets what the owners still do end before their database goes. */
    async [Symbol.asyncDispose](): Promise<void> {
      injectRuntimeComposition(undefined);
      vi.unstubAllGlobals();
      for (let settled = 0; settled < running.length; ) {
        settled = running.length;
        await Promise.allSettled(running);
      }
    },
  };
}

function ownerState(name: string, running: Promise<unknown>[]): DurableObjectState {
  const kept = new Map<string, unknown>();
  const storage: DurableObjectState["storage"] = {
    get: async <T>(key: string) => kept.get(key) as T | undefined,
    put: async (key, value) => void kept.set(key, value),
    delete: async (key: string) => kept.delete(key),
    getAlarm: async () => null,
    setAlarm: async () => undefined,
    deleteAlarm: async () => undefined,
    list: async () => new Map(),
    sync: async () => undefined,
    transaction: async (operation) => operation(storage),
  };
  return {
    id: { name, toString: () => name },
    ...{ storage, abort: () => undefined, blockConcurrencyWhile: (operation) => operation() },
    waitUntil: (work: Promise<unknown>) => void running.push(work),
  };
}
