import {
  type AdmittedMcpRead,
  type AdmittedMcpWrite,
  type ArtifactStore,
  allowDecision,
  CAPABILITY_REGISTRY,
  type ConversationParticipant,
  ConversationRefusedError,
  computePayloadHash,
  MCP_HTTP_LIMITS,
  MCP_READ_LIMITS,
  type McpCapabilityBinding,
  type McpNetworkPort,
  type McpReadEvidence,
  McpReadFailure,
  type McpRegistryInstallation,
  mcpReadArgumentsHash,
  type RuntimeAuthorizationContext,
  resolveMcpCapabilityRegistry,
  SafeMcpHttpClient,
  type StoredCommandProposal,
  sanitizeMcpReadEvidence,
  sweepDispatches,
  type TurnFiber,
  type TurnToolCall,
} from "@clockgrove/application";
import {
  type BrowserScope,
  constructActorAddress,
  decodeActorTargetBinding,
  decodeAttributionEnvelope,
  decodeCommandEnvelope,
  decodeOpaqueId,
  type QueueEnvelope,
  type VoiceMode,
} from "@clockgrove/contracts";
import { simulationTimeMs } from "@clockgrove/kernel";
import {
  approvedEffectHash,
  approvedEffectIdempotencyKey,
  type EffectIntentMetadata,
  MCP_READ_TURN_DEFAULTS,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlConversationStore,
  PostgreSqlDispatchStore,
  PostgreSqlEffectApprovals,
  PostgreSqlEffects,
  PostgreSqlJournal,
  PostgreSqlMcpReadAdmission,
  PostgreSqlMcpWriteAdmission,
  type RecordedEffect,
  type WebCryptoKeyring,
  withClientTransaction,
  withTrace,
} from "@clockgrove/persistence";
import { now, nowDate } from "./clock.js";
import { type ApprovalCallBinding, installOperatorScope } from "./effect-controls.js";
import { externalEffectsConsumer } from "./external-effects.js";
import { isHostedMcpNetwork } from "./hosted-mcp.js";
import { readPreviewWeather } from "./preview-captured-weather.js";

/** Use the same scoped client for artifact metadata and its optional admission callback. */
export function researchArtifactStore(
  client: PostgreSqlClient,
  keyring: Promise<WebCryptoKeyring>,
): ArtifactStore & Pick<PostgreSqlArtifactStore, "sealTalkInputs" | "sealTalkArtifact"> {
  const store = keyring.then((keyring) => new PostgreSqlArtifactStore(client, { keyring }));
  return {
    sealTalkArtifact: async (...args) => (await store).sealTalkArtifact(...args),
    sealTalkInputs: async (...args) => (await store).sealTalkInputs(...args),
    get: async (...args) => (await store).get(...args),
    put: async (...args) => (await store).put(...args),
  };
}

export interface ResearchResumeTarget {
  readonly scope: BrowserScope;
  readonly actorId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly principalId: string;
  readonly personaId: string;
}
export interface ResearchPolicy {
  readonly maxCalls: number;
  readonly maxModelSteps: number;
  readonly maxCostMicrousd: number;
  readonly modelStepReserveMicrousd: number;
}
export interface ResearchConfiguration {
  readonly environment: string;
  /**
   * Executor heartbeat interval for started attempts; tests shorten it. Composition refuses a value
   * that is not a whole number of milliseconds above 0 and at most `ATTEMPT_HEARTBEAT_MS`.
   */
  readonly attemptHeartbeatMs?: number;
  /** Isolated privileged internal connection; never the ordinary runtime pool. */
  readonly withClient: <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;
  /** Present for the restricted executor profile. Journal, dispatch and retry writes use runtime. */
  readonly withRuntimeClient?: ResearchConfiguration["withClient"];
  readonly artifacts: (client: PostgreSqlClient) => ArtifactStore;
  readonly network: McpNetworkPort;
  readonly adapter: {
    execute(request: AdmittedMcpRead, intent: EffectIntentMetadata): Promise<McpReadEvidence>;
    executeWrite?(
      request: AdmittedMcpWrite,
      intent: EffectIntentMetadata,
    ): Promise<McpReadEvidence>;
  };
  readonly publish: (message: QueueEnvelope<unknown>) => Promise<void>;
  readonly publishBatch?: (
    messages: readonly QueueEnvelope<unknown>[],
  ) => Promise<readonly PromiseSettledResult<void>[]>;
  readonly wake: (target: ResearchResumeTarget) => Promise<void>;
  readonly internalRead?: (
    target: ResearchResumeTarget,
    capability: string,
    input: unknown,
  ) => Promise<McpReadEvidence>;
  readonly policy?: ResearchPolicy;
  readonly toolCallReserveMicrousd?: number;
  readonly approvalExpirySeconds?: number;
  /**
   * The world's context budget and history window for the operator retry's turn (issue 359), read
   * when the retry runs; omitted, the decided defaults.
   */
  readonly context?: () => { readonly tokenBudget: number; readonly historyWindow: number };
  /**
   * Who approves the world's protected external writes that route to an operator (issue 359), from
   * `WORLD_APPROVER`; omitted, such a write is refused `approver_unconfigured`.
   */
  readonly approver?: WorldApprover | undefined;
}

/** The world owner's approver: one principal, or the current operators holding one role. */
export type WorldApprover = { readonly principal: string } | { readonly role: string };

/** Decodes `WORLD_APPROVER`; absent is unconfigured, and any other shape refuses the composition. */
export function worldApprover(raw: string | undefined): WorldApprover | undefined {
  if (raw === undefined || raw === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("WORLD_APPROVER unavailable");
  }
  const keys = value !== null && typeof value === "object" ? Object.keys(value) : [];
  const [key] = keys;
  const named = key === undefined ? undefined : (value as Record<string, unknown>)[key];
  if (keys.length !== 1 || (key !== "principal" && key !== "role"))
    throw new Error("WORLD_APPROVER unavailable");
  // The same grammar as every principal and role id (`decodeOpaqueId`), so any operator can be named.
  let id: string;
  try {
    id =
      key === "principal" ? decodeOpaqueId(named, "PrincipalId") : decodeOpaqueId(named, "RoleId");
  } catch {
    throw new Error("WORLD_APPROVER unavailable");
  }
  return key === "principal" ? { principal: id } : { role: id };
}

interface Context extends ResearchResumeTarget {
  readonly timelineKind: "live" | "branch";
  readonly partitionId: string;
  readonly streamId: string;
  readonly membershipId: string;
  readonly grants: string[];
  readonly roles: string[];
  readonly privacyCeiling: ConversationParticipant["privacyCeiling"];
  readonly simulationTime: string;
}
const metadataColumns = `tenant_id AS "tenantId",world_id AS "worldId",timeline_id AS "timelineId",
  effect_id AS "effectId",space_id AS "spaceId",idempotency_key AS "idempotencyKey",actor_id AS "actorId",
  principal_id AS "principalId",run_id AS "runId",call_id AS "callId",capability_id AS "capabilityId",
  grant_id AS "grantId",policy_version AS "policyVersion",arguments_hash AS "argumentsHash",
  arguments_artifact_id AS "argumentsArtifactId",reserved_microusd::float8 AS "reservedMicrousd"`;
const scoped = (intent: EffectIntentMetadata) => [
  intent.tenantId,
  intent.worldId,
  intent.timelineId,
  intent.effectId,
];
const internal = (capability: string) => capability === "inspect" || capability === "why";
// An attempt is lost only when neither its last heartbeat nor its start is this old: the executor
// is really gone, however long a write or its persistence takes (issue 366). The contract is the
// lost-attempt paragraph of docs/runbooks/runtime.md (heartbeat_at, ATTEMPT_HEARTBEAT_MS).
const ATTEMPT_RECONCILIATION_MS = 60_000;
// Decision (issue 366): four beats fit in the 60 s window, so one slow beat under contention
// does not lose the lease.
const ATTEMPT_HEARTBEAT_MS = 15_000;

type ResearchSweep = () => Promise<ResearchSweep | undefined>;

export async function runResearchSweeps(next: ResearchSweep | undefined) {
  while (next) next = await next();
}

export function composeResearch(configuration: ResearchConfiguration) {
  if (
    configuration.environment !== "local" &&
    (!configuration.withRuntimeClient ||
      !isHostedMcpNetwork(configuration.environment, configuration.network))
  )
    throw new Error("Research hosted configuration required");
  const policy: ResearchPolicy = configuration.policy ?? {
    maxCalls: MCP_READ_TURN_DEFAULTS.maxCalls,
    maxModelSteps: MCP_READ_TURN_DEFAULTS.maxModelSteps,
    maxCostMicrousd: MCP_READ_TURN_DEFAULTS.maxCostMicrousd,
    // Existing per-model envelope, retained conservatively even when actual cost is unknown.
    modelStepReserveMicrousd: 50_000,
  };
  // Engineering reservation, not a claimed price: unknown tool cost remains NULL and counted.
  const toolReserve = configuration.toolCallReserveMicrousd ?? 1_000;
  if (![...Object.values(policy), toolReserve].every((v) => Number.isSafeInteger(v) && v > 0))
    throw new Error("Research policy unavailable");
  // A longer beat would let the sweep take a live executor's attempt as lost; 0 would beat without
  // pause (issue 366 review).
  const heartbeatMs = configuration.attemptHeartbeatMs ?? ATTEMPT_HEARTBEAT_MS;
  if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs <= 0 || heartbeatMs > ATTEMPT_HEARTBEAT_MS)
    throw new Error("Research attempt heartbeat unavailable");

  const contextQuery = `SELECT f.session_id AS "sessionId",f.message_id AS "messageId",f.persona_id AS "personaId",t.kind AS "timelineKind",s.partition_id AS "partitionId",st.stream_id AS "streamId",m.membership_id AS "membershipId",
        m.grants,m.roles,m.privacy_ceiling AS "privacyCeiling",(SELECT coalesce(max(e.simulation_time),0)::text FROM clockgrove.${configuration.withRuntimeClient ? "research_partition_clock" : "events"} e WHERE e.tenant_id=s.tenant_id AND e.world_id=s.world_id AND e.timeline_id=s.timeline_id AND e.partition_id=s.partition_id) AS "simulationTime"
        FROM clockgrove.conversation_turn_fibers f
        JOIN clockgrove.conversation_sessions s USING(tenant_id,session_id)
        JOIN clockgrove.conversation_participants cp ON cp.tenant_id=f.tenant_id AND cp.session_id=f.session_id
          AND cp.principal_id=f.principal_id AND cp.persona_id=f.persona_id
        JOIN clockgrove.world_memberships m ON m.tenant_id=f.tenant_id AND m.world_id=f.world_id
          AND m.timeline_id=f.timeline_id AND m.space_id=s.space_id AND m.principal_id=f.principal_id
          AND m.persona_id=f.persona_id AND m.revoked_at IS NULL AND m.committed_at<=statement_timestamp()
        JOIN clockgrove.timelines t ON t.tenant_id=f.tenant_id AND t.world_id=f.world_id AND t.timeline_id=f.timeline_id
        JOIN clockgrove.timeline_partitions p ON p.tenant_id=s.tenant_id AND p.world_id=s.world_id
          AND p.timeline_id=s.timeline_id AND p.partition_id=s.partition_id
        JOIN LATERAL (SELECT stream_id FROM clockgrove.streams WHERE tenant_id=s.tenant_id
          AND world_id=s.world_id AND timeline_id=s.timeline_id AND partition_id=s.partition_id
          AND space_id=s.space_id ORDER BY stream_id LIMIT 1) st ON true`;
  async function context(
    client: PostgreSqlClient,
    target: ResearchResumeTarget,
    includeTerminal = false,
  ): Promise<Context | null> {
    const result = await client.query(
      `${contextQuery}
        WHERE f.tenant_id=$1 AND f.world_id=$2 AND f.timeline_id=$3 AND s.space_id=$4
          AND f.session_id=$5 AND f.message_id=$6 AND f.actor_id=$7 AND s.actor_id=$7
          AND f.principal_id=$8 AND f.persona_id=$9 AND s.state='active'
          AND ($10::boolean OR f.phase NOT IN ('completed','failed','cancelled','rejected','abandoned'))`,
      [
        target.scope.tenantId,
        target.scope.worldId,
        target.scope.timelineId,
        target.scope.spaceId,
        target.sessionId,
        target.messageId,
        target.actorId,
        target.principalId,
        target.personaId,
        includeTerminal,
      ],
    );
    const row = result.rows[0] as Omit<Context, keyof ResearchResumeTarget> | undefined;
    return row?.privacyCeiling.allowedCategories.includes("conversation")
      ? { ...target, ...row }
      : null;
  }
  function authorization(c: Context): ConversationParticipant {
    return {
      tenantId: c.scope.tenantId,
      principalId: decodeOpaqueId(c.principalId, "PrincipalId"),
      personaId: decodeOpaqueId(c.personaId, "WorldPersonaId"),
      privacyCeiling: c.privacyCeiling,
    };
  }
  async function wake(client: PostgreSqlClient, c: Context) {
    await wakeTurns(client, [c]);
  }
  // Each group shares a participant grant. Only an ordinary runtime connection can read traces.
  async function wakeTurns(client: PostgreSqlClient, turns: Context[]) {
    const readTrace = (runtime: PostgreSqlClient) =>
      withClientTransaction(runtime, { authorization: authorization(turns[0]!) }, async () => {
        const result = await runtime.query(
          `SELECT n, trace_id FROM jsonb_to_recordset($1::jsonb) AS t(n integer, session_id text, message_id text)
           JOIN clockgrove.conversation_turn_fibers f USING(session_id,message_id)
           WHERE f.tenant_id=$2 AND f.principal_id=$3 ORDER BY n`,
          [
            JSON.stringify(
              turns.map(({ sessionId, messageId }, n) => ({
                n,
                session_id: sessionId,
                message_id: messageId,
              })),
            ),
            turns[0]!.scope.tenantId,
            turns[0]!.principalId,
          ],
        );
        return result.rows as { n: number; trace_id: string }[];
      });
    const traces = configuration.withRuntimeClient
      ? await configuration.withRuntimeClient(readTrace)
      : await readTrace(client);
    for (const { n, trace_id: traceId } of traces)
      if (traceId) await withTrace({ traceId }, () => configuration.wake(turns[n]!));
  }
  function locator(c: Context, artifactId: string) {
    return {
      ...c.scope,
      partitionId: decodeOpaqueId(c.partitionId, "PartitionId"),
      artifactId: decodeOpaqueId(artifactId, "ArtifactId"),
    };
  }
  async function put(
    client: PostgreSqlClient,
    c: Context,
    id: string,
    value: unknown,
    admit?: () => Promise<void>,
  ) {
    await configuration.artifacts(client).put(
      authorization(c),
      {
        ...locator(c, id),
        bytes: new TextEncoder().encode(JSON.stringify(value)),
        mediaType: "application/json",
        privacyClass: "conversation",
        retentionClass: "durable",
      },
      admit,
    );
  }
  async function get(client: PostgreSqlClient, c: Context, id: string): Promise<unknown> {
    const stored = await configuration.artifacts(client).get(authorization(c), locator(c, id));
    if (stored.ref.privacyClass !== "conversation" || stored.ref.encryption !== "aes-256-gcm-v1")
      throw new Error("Research artifact unavailable");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stored.bytes));
  }
  async function target(
    client: PostgreSqlClient,
    intent: EffectIntentMetadata,
  ): Promise<Context | null> {
    const result = await client.query(
      `SELECT f.session_id AS "sessionId",f.message_id AS "messageId",f.persona_id AS "personaId"
      FROM clockgrove.conversation_turn_fibers f JOIN clockgrove.agent_runs r ON r.tenant_id=f.tenant_id AND r.session_id=f.session_id
        AND r.input_message_id=f.message_id WHERE r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3
        AND r.run_id=$4 AND f.actor_id=$5 AND f.principal_id=$6`,
      [
        intent.tenantId,
        intent.worldId,
        intent.timelineId,
        intent.runId,
        intent.actorId,
        intent.principalId,
      ],
    );
    const row = result.rows[0] as
      | { sessionId: string; messageId: string; personaId: string }
      | undefined;
    return row
      ? context(client, {
          scope: {
            tenantId: decodeOpaqueId(intent.tenantId, "TenantId"),
            worldId: decodeOpaqueId(intent.worldId, "WorldId"),
            timelineId: decodeOpaqueId(intent.timelineId, "TimelineId"),
            spaceId: decodeOpaqueId(intent.spaceId, "SpaceId"),
          },
          actorId: intent.actorId,
          principalId: intent.principalId,
          ...row,
        })
      : null;
  }
  async function killed(client: PostgreSqlClient, c: Context): Promise<boolean> {
    return (
      (
        await client.query(
          `SELECT 1 FROM clockgrove.mcp_read_switches WHERE disabled AND
      (scope='global' OR scope='world' AND tenant_id=$1 AND world_id=$2)`,
          [c.scope.tenantId, c.scope.worldId],
        )
      ).rows.length > 0
    );
  }
  function presentedHash(input: unknown): string {
    try {
      return mcpReadArgumentsHash(input);
    } catch {
      return mcpReadArgumentsHash({ invalidArguments: true });
    }
  }
  async function intentOf(client: PostgreSqlClient, scope: BrowserScope, effectId: string) {
    const found = await client.query(
      `SELECT ${metadataColumns} FROM clockgrove.effect_intents WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND effect_id=$4`,
      [scope.tenantId, scope.worldId, scope.timelineId, effectId],
    );
    return found.rows[0] as EffectIntentMetadata | undefined;
  }
  async function resolve(client: PostgreSqlClient, c: Context, proposal: StoredCommandProposal) {
    const installations = await client.query(
      `SELECT installation_id AS "installationId",url,status,snapshot,reviews,drifted,
      tenant_id AS "tenantId",world_id AS "worldId",timeline_id AS "timelineId" FROM clockgrove.mcp_installations
      WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3`,
      [c.scope.tenantId, c.scope.worldId, c.scope.timelineId],
    );
    const bindings = await client.query(
      `SELECT binding||jsonb_build_object('tenantId',tenant_id,'worldId',world_id,'timelineId',timeline_id) AS binding
      FROM clockgrove.mcp_bindings WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3`,
      [c.scope.tenantId, c.scope.worldId, c.scope.timelineId],
    );
    const bindingList = bindings.rows.map((v) => (v as { binding: McpCapabilityBinding }).binding);
    const resolved = resolveMcpCapabilityRegistry(
      installations.rows as McpRegistryInstallation[],
      bindingList,
      {
        ...c.scope,
        actorId: c.actorId,
        sessionId: c.sessionId,
        runtimeGrants: c.grants,
      },
      now,
    );
    const definition = resolved.registry.get(proposal.capability);
    const installation = installations.rows.find(
      (v) =>
        (v as { installationId: string }).installationId === definition?.remoteMcp?.installationId,
    ) as { url: string } | undefined;
    const scopes = ["tenant", "world", "timeline", "actor", "session"];
    const scopeIds = [
      c.scope.tenantId,
      c.scope.worldId,
      c.scope.timelineId,
      c.actorId,
      c.sessionId,
    ];
    const selected = bindingList
      .filter(
        (b) =>
          b.installationId === definition?.remoteMcp?.installationId &&
          b.candidateId === definition.remoteMcp.candidateId &&
          b.schemaHash === definition.remoteMcp.schemaHash &&
          b.protocolVersion === definition.remoteMcp.protocolVersion &&
          b.enabled &&
          b.effect === "allow" &&
          scopeIds[scopes.indexOf(b.scopeType)] === b.scopeId,
      )
      .sort((a, b) => scopes.indexOf(b.scopeType) - scopes.indexOf(a.scopeType));
    const decision = resolved.grants.authorize(proposal, undefined, {
      ...(installation ? { destination: installation.url } : {}),
      estimatedCostMicrousd: toolReserve,
      spentMicrousd: 0,
    });
    return {
      definition,
      installation,
      binding: selected[0],
      decision,
      available: resolved.grants.available().includes(proposal.capability),
    };
  }
  async function event(
    client: PostgreSqlClient,
    c: Context,
    intent: EffectIntentMetadata,
    proposal: StoredCommandProposal,
    idempotency: "none" | "application" | "provider" = "none",
  ) {
    const commandId = decodeOpaqueId(`trusted:research:${intent.effectId}`, "CommandId");
    const prior = await client.query(
      `SELECT 1 FROM clockgrove.journal_events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_id=$4 AND payload_hash=$5`,
      [
        c.scope.tenantId,
        c.scope.worldId,
        c.scope.timelineId,
        `${commandId}:event`,
        computePayloadHash({
          effectId: intent.effectId,
          callId: intent.callId,
          capabilityId: intent.capabilityId,
          argumentsHash: intent.argumentsHash,
          ...(intent.idempotencyKey !== intent.effectId
            ? {
                sessionId: c.sessionId,
                messageId: c.messageId,
                approvalIntent: intent,
                idempotency,
              }
            : {}),
        }),
      ],
    );
    if (prior.rows.length) return `${commandId}:event`;
    const binding = decodeActorTargetBinding({
      tenantId: c.scope.tenantId,
      worldId: c.scope.worldId,
      timelineId: c.scope.timelineId,
      kind: "world",
      id: c.scope.worldId,
    });
    const attribution = {
      principalId: decodeOpaqueId(c.principalId, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(c.membershipId, "WorldMembershipId"),
      personaId: decodeOpaqueId(c.personaId, "WorldPersonaId"),
      initiatorId: decodeOpaqueId(c.principalId, "PrincipalId"),
      effectiveActorId: decodeOpaqueId(c.actorId, "SubjectId"),
      causalRootActionId: decodeOpaqueId(commandId, "ActionId"),
    };
    const payload = {
      effectId: intent.effectId,
      callId: intent.callId,
      capabilityId: intent.capabilityId,
      argumentsHash: intent.argumentsHash,
      ...(intent.idempotencyKey !== intent.effectId
        ? { sessionId: c.sessionId, messageId: c.messageId, approvalIntent: intent, idempotency }
        : {}),
    };
    const raw = {
      schemaVersion: 2,
      commandId,
      type: "McpReadRequest",
      target: constructActorAddress(binding),
      expected: {},
      issuedAt: proposal.issuedAt,
      context: { version: 1, correlationId: commandId, requestId: commandId },
      attribution,
      payload,
    };
    const command = decodeCommandEnvelope(raw, binding, (v) => v);
    const authorityDecision = allowDecision({
      tenantId: c.scope.tenantId,
      worldId: c.scope.worldId,
      timelineId: c.scope.timelineId,
      commandId,
      attribution,
      inputs: {
        principalId: attribution.principalId,
        worldMembershipId: attribution.worldMembershipId,
        personaId: attribution.personaId,
        roles: c.roles.map((v) => decodeOpaqueId(v, "RoleId")),
        grants: c.grants.map((v) => decodeOpaqueId(v, "GrantRef")),
        privacyCeiling: c.privacyCeiling,
        // The engine resumes a recorded effect; no caller is present at this decision.
        callerKind: "system",
        authentication: { method: "system" },
      },
    });
    const route = {
      partitionId: decodeOpaqueId(c.partitionId, "PartitionId"),
      spaceId: c.scope.spaceId,
      streamId: decodeOpaqueId(c.streamId, "StreamId"),
    };
    const append = (runtime: PostgreSqlClient) =>
      new PostgreSqlJournal(runtime).execute({
        authorization: authorization(c),
        command,
        commandBytes: new TextEncoder().encode(JSON.stringify(raw)),
        route,
        authorityDecision,
        events: [
          {
            schemaVersion: 2,
            eventId: decodeOpaqueId(`${commandId}:event`, "EventId"),
            type: "McpReadRequested",
            ...route,
            simulationTime: simulationTimeMs(BigInt(c.simulationTime)),
            correlationId: decodeOpaqueId(commandId, "CorrelationId"),
            attribution: decodeAttributionEnvelope({
              ...attribution,
              authorityDecisionId: authorityDecision.authorityDecisionId,
            }),
            principalId: attribution.principalId,
            policyVersions: { research: "research-v1" },
            privacyClass: "conversation",
            payloadHash: computePayloadHash(payload),
            payload,
          },
        ],
        dispatches: [],
        stableResult: { effectId: intent.effectId },
        projectionDelta: null,
      });
    if (configuration.withRuntimeClient) await configuration.withRuntimeClient(append);
    else await append(client);
    return `${commandId}:event`;
  }
  async function reserveInternal(
    client: PostgreSqlClient,
    c: Context,
    intent: EffectIntentMetadata,
    eventId: string,
  ) {
    const turnId = mcpReadArgumentsHash({ sessionId: c.sessionId, turnId: c.messageId });
    const turnPolicy = {
      ...MCP_READ_TURN_DEFAULTS,
      maxCalls: policy.maxCalls,
      maxModelSteps: policy.maxModelSteps,
      maxCostMicrousd: policy.maxCostMicrousd,
    };
    const input = await get(client, c, intent.argumentsArtifactId!);
    await withClientTransaction(client, {}, async () => {
      const fiber = await client.query(
        `SELECT research_reserved_microusd::float8 AS reserved FROM clockgrove.conversation_turn_fibers
        WHERE tenant_id=$1 AND session_id=$2 AND message_id=$3 FOR UPDATE`,
        [c.scope.tenantId, c.sessionId, c.messageId],
      );
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `${c.scope.tenantId}/${c.scope.worldId}/${c.scope.timelineId}/mcp`,
      ]);
      const prior = await new PostgreSqlEffects(client).readInTransaction(intent);
      if (prior) return;
      await client.query(
        `INSERT INTO clockgrove.mcp_read_turn_budgets(tenant_id,world_id,timeline_id,turn_id,actor_id,principal_id,session_id,policy)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb) ON CONFLICT DO NOTHING`,
        [
          c.scope.tenantId,
          c.scope.worldId,
          c.scope.timelineId,
          turnId,
          c.actorId,
          c.principalId,
          c.sessionId,
          JSON.stringify(turnPolicy),
        ],
      );
      const budgets = await client.query(
        `SELECT calls,reserved_microusd::float8 AS cost,reserved_time_ms::float8 AS time,
        reserved_output_bytes::float8 AS output,policy=$5::jsonb AS match FROM clockgrove.mcp_read_turn_budgets
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND turn_id=$4 FOR UPDATE`,
        [c.scope.tenantId, c.scope.worldId, c.scope.timelineId, turnId, JSON.stringify(turnPolicy)],
      );
      const budget = budgets.rows[0] as {
        calls: number;
        cost: number;
        time: number;
        output: number;
        match: boolean;
      };
      if (!budget.match) throw new Error("Research policy conflicts");
      const count = await client.query(
        `SELECT count(*)::integer AS calls FROM clockgrove.mcp_read_admissions a
        JOIN clockgrove.effect_intents i USING(tenant_id,world_id,timeline_id,effect_id)
        WHERE a.tenant_id=$1 AND a.world_id=$2 AND a.timeline_id=$3 AND a.turn_id=$4 AND a.admitted AND i.capability_id=$5`,
        [c.scope.tenantId, c.scope.worldId, c.scope.timelineId, turnId, intent.capabilityId],
      );
      const decision = CAPABILITY_REGISTRY.grantsFor(c.grants).authorize(
        { capability: intent.capabilityId, input },
        new Map([[intent.capabilityId, (count.rows[0] as { calls: number }).calls]]),
      );
      const timeline = await client.query(
        "SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
        [c.scope.tenantId, c.scope.worldId, c.scope.timelineId],
      );
      const preview = (timeline.rows[0] as { kind: string }).kind !== "live";
      let reason = preview
        ? "preview_blocked"
        : (await killed(client, c))
          ? "kill_switch"
          : !decision.accepted
            ? decision.code
            : null;
      const time = 3 * MCP_HTTP_LIMITS.timeoutMs;
      if (
        !reason &&
        (budget.calls >= policy.maxCalls ||
          budget.cost + Number((fiber.rows[0] as { reserved: number }).reserved) >
            policy.maxCostMicrousd ||
          budget.time + time > turnPolicy.maxTimeMs ||
          budget.output + MCP_READ_LIMITS.outputBytes > turnPolicy.maxOutputBytes)
      )
        reason = "budget_exhausted";
      await new PostgreSqlEffects(client).reserveInTransaction(
        reason
          ? { ...intent, disposition: preview ? "blocked" : "refused", outcomeCode: reason }
          : {
              ...intent,
              disposition: "pending",
              dispatchId: `${intent.effectId}:dispatch`,
              eventId,
            },
      );
      const identity = {
        intent,
        turnId: c.messageId,
        sessionId: c.sessionId,
        installationId: "internal",
        dispatchId: `${intent.effectId}:dispatch`,
        eventId,
        policy: turnPolicy,
        presentedArgumentsHash: intent.argumentsHash,
      };
      await client.query(
        `INSERT INTO clockgrove.mcp_read_admissions(tenant_id,world_id,timeline_id,effect_id,turn_id,installation_id,identity,reserved_time_ms,reserved_output_bytes,admitted)
        VALUES($1,$2,$3,$4,$5,'internal',$6::jsonb,$7,$8,$9)`,
        [
          ...scoped(intent),
          turnId,
          JSON.stringify(identity),
          time,
          MCP_READ_LIMITS.outputBytes,
          reason === null,
        ],
      );
      if (!reason)
        await client.query(
          `UPDATE clockgrove.mcp_read_turn_budgets SET calls=calls+1,reserved_time_ms=reserved_time_ms+$5,reserved_output_bytes=reserved_output_bytes+$6
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND turn_id=$4`,
          [
            c.scope.tenantId,
            c.scope.worldId,
            c.scope.timelineId,
            turnId,
            time,
            MCP_READ_LIMITS.outputBytes,
          ],
        );
    });
  }
  async function publish(client: PostgreSqlClient, c: Context, limit = 16) {
    const sweep = (runtime: PostgreSqlClient) =>
      sweepDispatches(
        {
          authorization: authorization(c),
          channel: "external-effects",
          limit,
          leaseOwner: `research:${crypto.randomUUID()}`,
          leaseMs: 300_000,
          maxAttempts: 4,
          retryAfterMs: 1_000,
        },
        {
          store: new PostgreSqlDispatchStore(runtime),
          publisher: {
            publish: configuration.publish,
            ...(configuration.publishBatch && { publishBatch: configuration.publishBatch }),
          },
        },
      );
    if (configuration.withRuntimeClient) await configuration.withRuntimeClient(sweep);
    else await sweep(client);
  }
  async function recorded(
    client: PostgreSqlClient,
    c: Context,
    intent: EffectIntentMetadata,
    call: TurnToolCall,
  ): Promise<TurnToolCall | undefined> {
    const result = await new PostgreSqlEffects(client).reconcile(intent);
    if (!result || result.disposition === "pending" || result.disposition === "started")
      return undefined;
    let text = result.outcomeCode ?? "tool_failed";
    if (result.resultArtifactId !== null) {
      const evidence = sanitizeMcpReadEvidence(await get(client, c, result.resultArtifactId));
      if (evidence.trust !== "untrusted_evidence" || !Array.isArray(evidence.content))
        throw new Error("Research result unavailable");
      text = JSON.stringify(evidence);
    }
    const times = await client.query(
      `SELECT extract(epoch FROM (a.started_at-i.created_at))*1000 AS latency FROM clockgrove.effect_intents i LEFT JOIN clockgrove.effect_attempts a USING(tenant_id,world_id,timeline_id,effect_id)
      WHERE i.tenant_id=$1 AND i.world_id=$2 AND i.timeline_id=$3 AND i.effect_id=$4`,
      scoped(intent),
    );
    return {
      ...call,
      status: result.disposition === "blocked" ? "simulated" : result.disposition,
      code: result.outcomeCode,
      text,
      resultArtifactId: result.resultArtifactId,
      grantId: intent.grantId,
      queueLatencyMs:
        (times.rows[0] as { latency: unknown }).latency === null
          ? null
          : Number((times.rows[0] as { latency: unknown }).latency),
      costMicrousd: result.costMicrousd,
    };
  }
  function approvalAddress(scope: BrowserScope, effectId: string) {
    return { ...scope, approvalId: `${effectId}:approval` };
  }
  function protectedCall(resolved: Awaited<ReturnType<typeof resolve>>) {
    const effect = resolved.definition?.effect;
    return (
      effect === "external-write" ||
      effect === "destructive" ||
      effect === "cost" ||
      (effect === "network" && resolved.binding?.constraints.approvalRequired !== false)
    );
  }
  function intentFor(
    c: Context,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    call: TurnToolCall,
    resolved: Awaited<ReturnType<typeof resolve>>,
    input: unknown,
  ): EffectIntentMetadata {
    return {
      ...fiber.scope,
      effectId: call.effectId,
      idempotencyKey: protectedCall(resolved)
        ? approvedEffectIdempotencyKey(approvalAddress(fiber.scope, call.effectId))
        : call.effectId,
      actorId: fiber.actorId,
      principalId: c.principalId,
      runId: fiber.runId,
      callId: call.callId,
      capabilityId: proposal.capability,
      grantId:
        resolved.binding?.bindingId ?? resolved.definition?.requiredRuntimeGrant ?? "not_granted",
      policyVersion: "research-v1",
      argumentsHash: mcpReadArgumentsHash(input),
      argumentsArtifactId: `${call.effectId}:arguments`,
      reservedMicrousd: internal(proposal.capability) ? 0 : toolReserve,
    };
  }
  async function sealedCall(client: PostgreSqlClient, scope: BrowserScope, effectId: string) {
    const found = await client.query(
      `SELECT payload FROM clockgrove.journal_events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND event_id=$5`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        `trusted:research:${effectId}:event`,
      ],
    );
    return (
      found.rows[0] as
        | {
            payload: {
              approvalIntent?: EffectIntentMetadata;
              idempotency?: "none" | "application" | "provider";
            };
          }
        | undefined
    )?.payload;
  }
  async function approvalState(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    call: TurnToolCall,
  ): Promise<
    | "preview_blocked"
    | "not_required"
    | "waiting"
    | "approved"
    | "denied"
    | "expired"
    | "revoked"
    | "approver_unconfigured"
  > {
    return configuration.withClient(async (client) => {
      const c = await context(client, {
        scope: fiber.scope,
        actorId: fiber.actorId,
        sessionId: fiber.sessionId,
        messageId: fiber.messageId,
        principalId: participant.principalId,
        personaId: participant.personaId,
      });
      if (!c) return "revoked";
      const resolved = await resolve(client, c, proposal);
      if (c.timelineKind !== "live" && protectedCall(resolved)) return "preview_blocked";
      const address = approvalAddress(fiber.scope, call.effectId);
      const approvals = new PostgreSqlEffectApprovals(client);
      const prior = await approvals.read(address);
      // Consumption already reserved this exact effect. Reconcile its recorded outcome even
      // after policy changes; dispatch still rechecks current authority before any network I/O.
      if (prior?.state === "consumed") return "approved";
      if (!protectedCall(resolved) && !prior) return "not_required";
      const activation = await client.query(
        `SELECT 1 FROM clockgrove.actor_activations WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND session_id=$4 AND message_id=$5`,
        [c.scope.tenantId, c.scope.worldId, c.scope.timelineId, c.sessionId, c.messageId],
      );
      if (
        !resolved.decision.accepted ||
        (!activation.rows.length && !c.grants.includes(proposal.capability)) ||
        (await killed(client, c))
      )
        return prior ? "revoked" : "not_required";
      let intent = intentFor(c, fiber, proposal, call, resolved, resolved.decision.input);
      const sealed = await sealedCall(client, fiber.scope, call.effectId);
      if (sealed?.approvalIntent) intent = { ...intent, runId: sealed.approvalIntent.runId };
      if (prior && sealed?.idempotency !== (resolved.binding?.constraints.idempotency ?? "none"))
        return "revoked";
      const eventId = `trusted:research:${intent.effectId}:event`;
      const effectHash = approvedEffectHash({
        ...intent,
        disposition: "pending",
        dispatchId: `${intent.effectId}:dispatch`,
        eventId,
      });
      if (
        prior &&
        (prior.argumentsHash !== intent.argumentsHash || prior.effectHash !== effectHash)
      )
        return "revoked";
      let approval = prior;
      if (!approval) {
        let approver = c.principalId;
        if (activation.rows.length) {
          // The world's named approver, never whichever operator sorts first (issue 359).
          const named = configuration.approver;
          if (named === undefined) return "approver_unconfigured";
          const operators = await client.query(
            `SELECT DISTINCT principal_id FROM clockgrove.world_memberships WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND revoked_at IS NULL AND committed_at<=clock_timestamp() AND grants @> ARRAY['runtime:world-operate'] AND privacy_ceiling->'allowedCategories' ? 'conversation' AND ${"principal" in named ? "principal_id=$5" : "roles @> ARRAY[$5]::text[]"} ORDER BY principal_id LIMIT 2`,
            [
              c.scope.tenantId,
              c.scope.worldId,
              c.scope.timelineId,
              c.scope.spaceId,
              "principal" in named ? named.principal : named.role,
            ],
          );
          // A role two current operators hold names no one approver: refused, not routed by id order.
          if (operators.rows.length > 1) return "approver_unconfigured";
          const operator = (operators.rows[0] as { principal_id: string } | undefined)
            ?.principal_id;
          if (!operator) return "revoked";
          approver = operator;
        }
        await put(client, c, intent.argumentsArtifactId!, resolved.decision.input);
        await event(
          client,
          c,
          intent,
          proposal,
          resolved.binding?.constraints.idempotency ?? "none",
        );
        approval = await approvals.request({
          ...address,
          spaceId: c.scope.spaceId,
          effectId: intent.effectId,
          principalId: c.principalId,
          approverPrincipalId: approver,
          expirySeconds: configuration.approvalExpirySeconds ?? 600,
          argumentsHash: intent.argumentsHash,
          effectHash,
          argumentsArtifactId: intent.argumentsArtifactId,
        });
      }
      return approval.state === "pending"
        ? "waiting"
        : approval.state === "consumed"
          ? "approved"
          : approval.state;
    });
  }
  async function approvalContext(
    client: PostgreSqlClient,
    scope: BrowserScope,
    effectId: string,
    includeTerminal = false,
  ) {
    const found = await client.query(
      `SELECT f.session_id AS "sessionId",f.message_id AS "messageId",f.actor_id AS "actorId",f.principal_id AS "principalId",f.persona_id AS "personaId"
      FROM clockgrove.journal_events e JOIN clockgrove.conversation_turn_fibers f ON f.tenant_id=e.tenant_id AND f.world_id=e.world_id AND f.timeline_id=e.timeline_id
      AND f.session_id=e.payload->>'sessionId' AND f.message_id=e.payload->>'messageId'
      WHERE e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3 AND e.space_id=$4 AND e.event_id=$5`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        `trusted:research:${effectId}:event`,
      ],
    );
    const row = found.rows[0] as Omit<ResearchResumeTarget, "scope"> | undefined;
    return row ? context(client, { ...row, scope }, includeTerminal) : null;
  }
  async function approvalTarget(
    scope: BrowserScope,
    approvalId: string,
  ): Promise<ResearchResumeTarget | null> {
    return configuration.withClient(async (client) => {
      const approval = await new PostgreSqlEffectApprovals(client).read({ ...scope, approvalId });
      return approval?.spaceId === scope.spaceId
        ? approvalContext(client, scope, approval.effectId)
        : null;
    });
  }
  async function admitApproval(
    client: PostgreSqlClient,
    auth: RuntimeAuthorizationContext,
    approval: ApprovalCallBinding,
  ) {
    const scope: BrowserScope = {
      tenantId: decodeOpaqueId(approval.tenantId, "TenantId"),
      worldId: decodeOpaqueId(approval.worldId, "WorldId"),
      timelineId: decodeOpaqueId(approval.timelineId, "TimelineId"),
      spaceId: decodeOpaqueId(approval.spaceId, "SpaceId"),
    };
    const c = await approvalContext(client, scope, approval.effectId, true);
    if (
      !c ||
      c.timelineKind !== "live" ||
      approval.principalId !== c.principalId ||
      approval.approverPrincipalId !== auth.principalId
    )
      return null;
    const rows = await client.query(
      `SELECT 1 FROM clockgrove.actor_activations WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND session_id=$4 AND message_id=$5`,
      [scope.tenantId, scope.worldId, scope.timelineId, c.sessionId, c.messageId],
    );
    const recorded = await client.query(
      `SELECT payload FROM clockgrove.journal_events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_id=$4`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        `trusted:research:${approval.effectId}:event`,
      ],
    );
    const payload = (
      recorded.rows[0] as { payload: { capabilityId: string; argumentsHash: string } } | undefined
    )?.payload;
    if (!payload || payload.argumentsHash !== approval.argumentsHash) return null;
    const resolved = await resolve(client, c, {
      capability: payload.capabilityId,
      input: {},
      issuedAt: nowDate().toISOString(),
    });
    if (
      !protectedCall(resolved) ||
      !resolved.binding ||
      !resolved.available ||
      (await killed(client, c))
    )
      return null;
    if (rows.rows.length || auth.principalId !== c.principalId) return { operator: true as const };
    if (!c.grants.includes(payload.capabilityId)) return null;
    return { sessionId: c.sessionId };
  }
  async function retry(scope: BrowserScope, effectId: string, auth: RuntimeAuthorizationContext) {
    if (
      auth.tenantId !== scope.tenantId ||
      !auth.privacyCeiling.allowedCategories.includes("conversation")
    )
      throw new Error("Effect retry unavailable");
    const admitRetry = async (client: PostgreSqlClient) => {
      const members = configuration.withRuntimeClient
        ? "clockgrove.recovery_operator($1,$2,$3,$4)"
        : "clockgrove.world_memberships";
      const membership = await client.query(
        `SELECT persona_id AS "personaId",privacy_ceiling AS "privacyCeiling" FROM ${members}
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND principal_id=$5
        ${configuration.withRuntimeClient ? "" : "AND revoked_at IS NULL AND committed_at<=clock_timestamp()"} AND grants @> ARRAY['runtime:world-operate'] AND privacy_ceiling->'allowedCategories' ? 'conversation'`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, auth.principalId],
      );
      const member = membership.rows[0] as
        | { personaId: string; privacyCeiling: ConversationParticipant["privacyCeiling"] }
        | undefined;
      if (!member) throw new Error("Effect retry unavailable");
      const found = await client.query(
        `SELECT ${metadataColumns} FROM clockgrove.effect_intents WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND effect_id=$5 AND disposition='uncertain'`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, effectId],
      );
      const original = found.rows[0] as EffectIntentMetadata | undefined;
      if (!original?.argumentsArtifactId) throw new Error("Effect retry unavailable");
      const participant: ConversationParticipant = {
        ...auth,
        personaId: decodeOpaqueId(member.personaId, "WorldPersonaId"),
        privacyCeiling: member.privacyCeiling,
      };
      const sessionId = `effect-retry:${crypto.randomUUID()}`;
      const messageId = `effect-retry:${crypto.randomUUID()}`;
      const location = await client.query(
        `SELECT t.kind AS "timelineKind",p.partition_id AS "partitionId",s.stream_id AS "streamId",m.membership_id AS "membershipId",m.grants,m.roles
        FROM ${members} m JOIN clockgrove.timeline_partitions p USING(tenant_id,world_id,timeline_id,space_id)
        JOIN clockgrove.timelines t USING(tenant_id,world_id,timeline_id)
        JOIN clockgrove.streams s USING(tenant_id,world_id,timeline_id,partition_id,space_id)
        WHERE m.tenant_id=$1 AND m.world_id=$2 AND m.timeline_id=$3 AND m.space_id=$4 AND m.principal_id=$5 ORDER BY s.stream_id LIMIT 1`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, auth.principalId],
      );
      const row = location.rows[0] as
        | Pick<
            Context,
            "timelineKind" | "partitionId" | "streamId" | "membershipId" | "grants" | "roles"
          >
        | undefined;
      if (row?.timelineKind !== "live") throw new Error("Effect retry unavailable");
      const c: Context = {
        ...row,
        scope,
        sessionId,
        messageId,
        actorId: original.actorId,
        principalId: auth.principalId,
        personaId: member.personaId,
        privacyCeiling: member.privacyCeiling,
        simulationTime: "0",
      };
      return {
        c,
        participant,
        original,
        sessionId,
        messageId,
        argumentsId: original.argumentsArtifactId,
      };
    };
    const admitted = configuration.withRuntimeClient
      ? await configuration.withRuntimeClient((client) =>
          withClientTransaction(client, { authorization: auth }, async () => {
            await installOperatorScope(client, scope);
            return admitRetry(client);
          }),
        )
      : await configuration.withClient(admitRetry);
    const { c, participant, original, sessionId, messageId, argumentsId } = admitted;
    // Recheck the exact call under the usual executor restrictions before opening the retry turn.
    return configuration.withClient(async (client) => {
      const input = await get(client, c, argumentsId);
      const proposal: StoredCommandProposal = {
        capability: original.capabilityId,
        input,
        issuedAt: nowDate().toISOString(),
      };
      const resolved = await resolve(client, c, proposal);
      const originalCall = await sealedCall(client, scope, effectId);
      const declaration = resolved.binding?.constraints.idempotency ?? "none";
      const admission = await client.query(
        `SELECT identity->>'idempotency' AS idempotency FROM clockgrove.mcp_read_admissions
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND effect_id=$4 AND admitted`,
        [scope.tenantId, scope.worldId, scope.timelineId, effectId],
      );
      const originalDeclaration =
        originalCall?.idempotency ??
        (admission.rows[0] as { idempotency: string } | undefined)?.idempotency;
      if (
        !resolved.decision.accepted ||
        !c.grants.includes(original.capabilityId) ||
        !["application", "provider"].includes(declaration) ||
        declaration !== originalDeclaration ||
        mcpReadArgumentsHash(input) !== original.argumentsHash ||
        (await killed(client, c))
      )
        throw new Error("Effect retry unavailable");
      // The retry opens in the voice of the session the uncertain effect came from (issue 354): that
      // session opened in the voice its actor declares, so the retry speaks as the original did. An
      // effect with no originating session for its actor (its run is optional) keeps the retry's
      // earlier voice, `cognitive`, so every effect retryable before stays retryable.
      const voiceMode: VoiceMode =
        (
          (
            await client.query(
              `SELECT s.voice_mode FROM clockgrove.agent_runs r JOIN clockgrove.conversation_sessions s
              ON s.tenant_id=r.tenant_id AND s.session_id=r.session_id
            WHERE r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3 AND r.run_id=$4 AND s.actor_id=$5`,
              [scope.tenantId, scope.worldId, scope.timelineId, original.runId, original.actorId],
            )
          ).rows[0] as { voice_mode: VoiceMode } | undefined
        )?.voice_mode ?? "cognitive";
      const context = configuration.context?.();
      const retryTurn = async (runtime: PostgreSqlClient) => {
        const store = new PostgreSqlConversationStore(
          runtime,
          configuration.artifacts(runtime),
          () => sessionId,
          undefined,
          context?.tokenBudget,
          context?.historyWindow,
          undefined,
          undefined,
          undefined,
          now,
          // Its refusal reaches the operator as `effect_control_refused`: it never delivers a
          // principal's warning (issue 270).
          false,
        );
        const session = await store.open(participant, {
          scope,
          actorId: decodeOpaqueId(original.actorId, "ObjectId"),
          voiceMode,
        });
        const accepted = await store.acceptTurn(participant, {
          scope,
          sessionId: session.sessionId,
          messageId,
          text: `Operator retry of uncertain effect ${effectId}`,
        });
        let fiber = (await store.claimTurn(participant, accepted.fiber!, "effect-retry", 0))!;
        fiber = (await store.answerTurn(participant, fiber, {
          text: "Operator requested a fresh approval for the exact uncertain write.",
          command: { capability: original.capabilityId, input },
        }))!;
        const rootKey =
          /^retry:([a-f0-9]{64}):/.exec(effectId)?.[1] ??
          mcpReadArgumentsHash({
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            timelineId: scope.timelineId,
            effectId,
          });
        const id = `retry:${rootKey}:${crypto.randomUUID()}`;
        fiber = (await store.waitForTool(participant, fiber, {
          callId: id,
          effectId: id,
          capability: original.capabilityId,
        }))!;
        const call = (await store.researchState(participant, fiber)).calls.at(-1)!;
        // This call creates only the approval. Dispatch remains behind the ordinary durable wait.
        await approvalState(
          participant,
          fiber,
          (await store.commandProposal(participant, fiber))!,
          call,
        );
        await store.waitForApproval(participant, fiber);
        return {
          approvalId: approvalAddress(scope, id).approvalId,
          sessionId: session.sessionId,
          messageId,
        };
      };
      return configuration.withRuntimeClient
        ? configuration.withRuntimeClient(retryTurn)
        : retryTurn(client);
    });
  }
  async function executeTool(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    call: TurnToolCall,
  ) {
    try {
      return await configuration.withClient(async (client) => {
        const c = await context(client, {
          scope: fiber.scope,
          actorId: fiber.actorId,
          sessionId: fiber.sessionId,
          messageId: fiber.messageId,
          principalId: participant.principalId,
          personaId: participant.personaId,
        });
        if (!c)
          return {
            ...call,
            status: "refused" as const,
            code: "context_revoked",
            text: "Tool refused: context_revoked",
          };
        if (
          proposal.capability === "inspect" &&
          typeof proposal.input === "object" &&
          proposal.input !== null &&
          "capturedWeather" in proposal.input
        ) {
          const gate = [c.scope.tenantId, c.scope.worldId, c.scope.timelineId];
          const admit = async () => {
            const result = await client.query(
              "SELECT clockgrove.admit_preview_activity($1,$2,$3) AS active",
              gate,
            );
            if ((result.rows[0] as { active: boolean }).active !== true)
              throw new ConversationRefusedError("branch_stopped");
          };
          try {
            if (c.timelineKind === "branch") {
              await withClientTransaction(client, { authorization: authorization(c) }, async () => {
                await admit();
                return true;
              });
            }
            const readCapture = (runtime: PostgreSqlClient) =>
              readPreviewWeather(
                runtime,
                configuration.artifacts(runtime),
                fiber,
                call,
                authorization(c),
                c.grants,
                proposal,
              );
            const frozen =
              c.timelineKind === "branch" &&
              call.capability === proposal.capability &&
              !(await killed(client, c))
                ? configuration.withRuntimeClient
                  ? await configuration.withRuntimeClient(readCapture)
                  : await readCapture(client)
                : undefined;
            if (!frozen)
              return {
                ...call,
                status: "refused" as const,
                code: "capture_unavailable",
                text: "Tool refused: capture_unavailable",
                costMicrousd: 0,
              };
            const evidence: McpReadEvidence = {
              trust: "untrusted_evidence",
              status: "ok",
              content: [{ type: "text", text: JSON.stringify(frozen) }],
              sanitized: false,
              costMicrousd: null,
            };
            const resultArtifactId = `${call.effectId}:result`;
            await put(client, c, resultArtifactId, evidence, admit);
            return {
              ...call,
              status: "simulated" as const,
              code: "captured_preview_read",
              grantId: CAPABILITY_REGISTRY.get("inspect")!.requiredRuntimeGrant,
              resultArtifactId,
              costMicrousd: 0,
              text: JSON.stringify(evidence),
            };
          } catch (error) {
            if (error instanceof ConversationRefusedError && error.code === "branch_stopped")
              return {
                ...call,
                status: "refused" as const,
                code: "branch_stopped",
                text: "Tool refused: branch_stopped",
                costMicrousd: 0,
              };
            throw error;
          }
        }
        let intent = await intentOf(client, fiber.scope, call.effectId);
        if (!intent) {
          const resolved = await resolve(client, c, proposal);
          let reason: string | null = resolved.decision.accepted ? null : resolved.decision.code;
          let input: unknown = resolved.decision.accepted
            ? resolved.decision.input
            : proposal.input;
          let hash: string;
          try {
            hash = mcpReadArgumentsHash(input);
          } catch {
            input = {};
            hash = mcpReadArgumentsHash({ invalidArguments: true });
            reason = "invalid_input";
          }
          intent = intentFor(c, fiber, proposal, call, resolved, input);
          const sealed = await sealedCall(client, fiber.scope, call.effectId);
          if (sealed?.approvalIntent) intent = { ...intent, runId: sealed.approvalIntent.runId };
          if (reason === "invalid_input") intent = { ...intent, argumentsHash: hash };
          await put(client, c, intent.argumentsArtifactId!, input);
          const eventId = await event(
            client,
            c,
            intent,
            proposal,
            resolved.binding?.constraints.idempotency ?? "none",
          );
          if (reason)
            await new PostgreSqlEffects(client).reserve({
              ...intent,
              disposition: "refused",
              outcomeCode: reason,
            });
          else if (internal(proposal.capability)) {
            await reserveInternal(client, c, intent, eventId);
          } else if (protectedCall(resolved) && c.timelineKind !== "live") {
            await new PostgreSqlEffects(client).reserve({
              ...intent,
              disposition: "blocked",
              outcomeCode: "preview_blocked",
            });
          } else if (protectedCall(resolved)) {
            const approval = await new PostgreSqlEffectApprovals(client).read(
              approvalAddress(fiber.scope, call.effectId),
            );
            if (!approval || !["approved", "consumed"].includes(approval.state)) return undefined;
            await new PostgreSqlMcpWriteAdmission(client, (admitted) =>
              new SafeMcpHttpClient(configuration.network).validate(admitted.endpoint),
            ).reserve({
              intent,
              approval,
              idempotency: resolved.binding?.constraints.idempotency ?? "none",
              turnId: fiber.messageId,
              sessionId: fiber.sessionId,
              installationId: resolved.definition?.remoteMcp?.installationId ?? "unavailable",
              arguments: input,
              dispatchId: `${call.effectId}:dispatch`,
              eventId,
              policy: {
                ...MCP_READ_TURN_DEFAULTS,
                maxCalls: policy.maxCalls,
                maxModelSteps: policy.maxModelSteps,
                maxCostMicrousd: policy.maxCostMicrousd,
              },
            });
          } else
            await new PostgreSqlMcpReadAdmission(client, (admitted) =>
              new SafeMcpHttpClient(configuration.network).validate(admitted.endpoint),
            ).reserve({
              intent,
              idempotency: resolved.binding?.constraints.idempotency ?? "none",
              turnId: fiber.messageId,
              sessionId: fiber.sessionId,
              installationId: resolved.definition?.remoteMcp?.installationId ?? "unavailable",
              arguments: input,
              dispatchId: `${call.effectId}:dispatch`,
              eventId,
              policy: {
                ...MCP_READ_TURN_DEFAULTS,
                maxCalls: policy.maxCalls,
                maxModelSteps: policy.maxModelSteps,
                maxCostMicrousd: policy.maxCostMicrousd,
              },
            });
        } else if (
          intent.argumentsHash !== presentedHash(proposal.input) ||
          intent.capabilityId !== proposal.capability ||
          intent.principalId !== participant.principalId ||
          intent.actorId !== fiber.actorId
        ) {
          const originalIntent = intent;
          await withClientTransaction(client, {}, () =>
            client.query(
              `INSERT INTO clockgrove.mcp_read_retry_refusals
            (tenant_id,world_id,timeline_id,effect_id,retry_hash,presented_arguments_hash,outcome_code)
            VALUES($1,$2,$3,$4,$5,$6,'arguments_changed') ON CONFLICT DO NOTHING`,
              [
                ...scoped(originalIntent),
                mcpReadArgumentsHash({
                  callId: call.callId,
                  capability: proposal.capability,
                  argumentsHash: presentedHash(proposal.input),
                }),
                presentedHash(proposal.input),
              ],
            ),
          );
          return {
            ...call,
            status: "refused" as const,
            code: "arguments_changed",
            text: "Tool refused: arguments_changed",
          };
        }
        const completed = await recorded(client, c, intent, call);
        if (completed) return completed;
        await publish(client, c);
        return undefined;
      });
    } catch {
      throw new Error("Research unavailable");
    }
  }

  async function toolIntended(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    call: TurnToolCall,
  ): Promise<boolean> {
    if (participant.tenantId !== fiber.scope.tenantId) return false;
    return configuration.withClient(
      async (client) => (await intentOf(client, fiber.scope, call.effectId)) !== undefined,
    );
  }

  async function waitForToolStart(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    call: TurnToolCall,
  ): Promise<boolean> {
    try {
      if (participant.tenantId !== fiber.scope.tenantId) return false;
      // Reuse the existing recovery window and one-second publication-recovery cadence.
      const deadline = now() + ATTEMPT_RECONCILIATION_MS;
      while (now() < deadline) {
        const progress = await configuration.withClient(async (client) => {
          const found = await client.query(
            `SELECT i.disposition,a.attempt_id FROM clockgrove.effect_intents i
              JOIN clockgrove.agent_runs r ON r.tenant_id=i.tenant_id AND r.run_id=i.run_id
              JOIN clockgrove.conversation_turn_fibers f ON f.tenant_id=r.tenant_id
                AND f.session_id=r.session_id AND f.message_id=r.input_message_id
              LEFT JOIN clockgrove.effect_attempts a ON a.tenant_id=i.tenant_id
                AND a.world_id=i.world_id AND a.timeline_id=i.timeline_id AND a.effect_id=i.effect_id
              WHERE i.tenant_id=$1 AND i.world_id=$2 AND i.timeline_id=$3 AND i.space_id=$4
                AND i.effect_id=$5 AND i.call_id=$6 AND i.actor_id=$7 AND i.principal_id=$8
                AND r.session_id=$9 AND r.input_message_id=$10 AND f.principal_id=$8 AND f.persona_id=$11
                AND f.actor_id=$7 AND f.world_id=$2 AND f.timeline_id=$3
                AND r.actor_id=$7 AND r.principal_id=$8 AND r.world_id=$2 AND r.timeline_id=$3 AND r.space_id=$4`,
            [
              fiber.scope.tenantId,
              fiber.scope.worldId,
              fiber.scope.timelineId,
              fiber.scope.spaceId,
              call.effectId,
              call.callId,
              fiber.actorId,
              participant.principalId,
              fiber.sessionId,
              fiber.messageId,
              participant.personaId,
            ],
          );
          return found.rows[0] as { disposition: string; attempt_id: string | null } | undefined;
        });
        if (!progress) return false;
        if (progress.attempt_id !== null) return true;
        if (progress.disposition !== "pending") return false;
        // The connection has closed before waiting; this observes progress and never republishes.
        await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      }
      return false;
    } catch {
      throw new Error("Research progress unavailable");
    }
  }

  async function failUnsent(
    client: PostgreSqlClient,
    intent: EffectIntentMetadata,
    outcomeCode = "queue_failed",
  ) {
    const effects = new PostgreSqlEffects(client);
    const existing = await effects.read(intent);
    if (existing?.disposition !== "pending") return;
    const attemptId = crypto.randomUUID();
    if ((await effects.claim(intent, attemptId)).claimed)
      await effects.complete(intent, attemptId, {
        disposition: "failed",
        outcomeCode,
        resultArtifactId: null,
        costMicrousd: 0,
      });
  }
  async function reconcileStale(
    client: PostgreSqlClient,
    intent: EffectIntentMetadata,
    staleAtSweep = false,
  ): Promise<RecordedEffect | null> {
    const effects = new PostgreSqlEffects(client);
    const existing = await effects.reconcile(intent);
    if (existing?.disposition !== "started") return existing;
    if (!existing.attemptId) return existing;
    if (!staleAtSweep) {
      const stale = await client.query(
        `SELECT 1 FROM clockgrove.effect_attempts WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND effect_id=$4
      AND disposition='started' AND coalesce(heartbeat_at,started_at)<=statement_timestamp()-$5::integer*interval '1 millisecond'`,
        [...scoped(intent), ATTEMPT_RECONCILIATION_MS],
      );
      if (stale.rows.length === 0) return existing;
    }
    const c = await target(client, intent);
    let completion = {
      disposition: "uncertain" as "succeeded" | "failed" | "uncertain",
      outcomeCode: "tool_uncertain",
      resultArtifactId: null as string | null,
      costMicrousd: null,
    };
    if (c) {
      try {
        const id = `${intent.effectId}:result`;
        const evidence = sanitizeMcpReadEvidence(await get(client, c, id));
        if (
          evidence.trust === "untrusted_evidence" &&
          ["ok", "tool_error"].includes(evidence.status)
        )
          completion = {
            ...completion,
            disposition: evidence.status === "ok" ? "succeeded" : "failed",
            outcomeCode: evidence.status === "ok" ? "ok" : "tool_error",
            resultArtifactId: id,
          };
      } catch {
        /* A result not durably sealed cannot establish success. */
      }
    }
    try {
      // The stale query above is advisory: complete() rechecks the lease under the intent lock, so
      // a heartbeat that commits in between leaves the attempt started for its live executor.
      return await effects.complete(intent, existing.attemptId, completion, {
        leaseExpiredMs: ATTEMPT_RECONCILIATION_MS,
      });
    } catch {
      return effects.reconcile(intent);
    }
  }
  const consumer = externalEffectsConsumer({
    heartbeat: {
      everyMs: heartbeatMs,
      beat: (intent, id) =>
        configuration.withClient((client) => new PostgreSqlEffects(client).heartbeat(intent, id)),
    },
    effects: {
      resolveDispatch: (message) =>
        configuration.withClient((client) =>
          new PostgreSqlEffects(client).resolveDispatch(message),
        ),
      claim: (intent, id) =>
        configuration.withClient((client) => new PostgreSqlEffects(client).claim(intent, id)),
      complete: (intent, id, result) =>
        configuration.withClient((client) =>
          new PostgreSqlEffects(client).complete(intent, id, result),
        ),
      reconcile: (address) =>
        configuration.withClient(async (client) => {
          const found = await client.query(
            `SELECT ${metadataColumns} FROM clockgrove.effect_intents WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND effect_id=$4`,
            [address.tenantId, address.worldId, address.timelineId, address.effectId],
          );
          const intent = found.rows[0] as EffectIntentMetadata | undefined;
          return intent ? reconcileStale(client, intent) : null;
        }),
    },
    admit: (intent) =>
      configuration.withClient(async (client) => {
        const c = await target(client, intent);
        if (!c || !intent.argumentsArtifactId) return null;
        const args = await get(client, c, intent.argumentsArtifactId);
        if (internal(intent.capabilityId)) {
          if (await killed(client, c)) return null;
          const decision = CAPABILITY_REGISTRY.grantsFor(c.grants).authorize({
            capability: intent.capabilityId,
            input: args,
          });
          return decision.accepted
            ? {
                admittedReadOnly: true,
                endpoint: `https://clockgrove.invalid/${intent.capabilityId}`,
                toolName: intent.capabilityId,
                arguments: decision.input as AdmittedMcpRead["arguments"],
              }
            : null;
        }
        const write = await new PostgreSqlMcpWriteAdmission(client).admit(intent, args);
        if (write) return { ...write, admittedReadOnly: false as const };
        const read = await new PostgreSqlMcpReadAdmission(client).admit(intent, args);
        if (!read) return null;
        const resolved = await resolve(client, c, {
          capability: intent.capabilityId,
          input: args,
          issuedAt: nowDate().toISOString(),
        });
        return resolved.definition?.effect === "network"
          ? { ...read, admittedReadOnly: false as const }
          : read;
      }),
    adapter: {
      execute: async (request, intent) => {
        if (!internal(intent.capabilityId)) {
          if (request.admittedReadOnly) return configuration.adapter.execute(request, intent);
          if (!configuration.adapter.executeWrite)
            throw new McpReadFailure("write_unavailable", "not_sent");
          return configuration.adapter.executeWrite(request, intent);
        }
        return configuration.withClient(async (client) => {
          const c = await target(client, intent);
          if (!c || !configuration.internalRead) throw new Error("Internal tool unavailable");
          return configuration.internalRead(c, intent.capabilityId, request.arguments);
        });
      },
    },
    persistResult: (intent, evidence) =>
      configuration.withClient(async (client) => {
        const c = await target(client, intent);
        if (!c) throw new Error("Research context unavailable");
        const id = `${intent.effectId}:result`;
        await put(client, c, id, sanitizeMcpReadEvidence(evidence));
        return id;
      }),
    attemptId: () => crypto.randomUUID(),
    knownCost: (intent) => (internal(intent.capabilityId) ? 0 : null),
    completed: (intent) =>
      configuration.withClient(async (client) => {
        const c = await target(client, intent);
        if (c) await wake(client, c);
      }),
  });
  // #3619: at most eight rounds of four independent grants or repairs.
  // Count first occurrences in key order so the page is a contiguous prefix,
  // even if a grant recurs after the cut. Look ahead one row for continuation.
  type Position = string[] | null;
  async function page<T>(
    client: PostgreSqlClient,
    query: string,
    values: readonly unknown[],
    run: (group: T[]) => Promise<void>,
    failed: (reason: unknown) => void,
  ): Promise<Position> {
    const { rows } = await client.query(
      `${query},
      occurrences AS (
        SELECT k, bucket, checks, row_number() OVER (PARTITION BY bucket ORDER BY k) AS occurrence
        FROM candidates
      ), ranked AS (
        SELECT *, count(*) FILTER (WHERE occurrence=1 AND bucket IS NOT NULL) OVER (ORDER BY k) AS groups_seen,
          row_number() OVER (ORDER BY k) AS ordinal, lead(k) OVER (ORDER BY k) AS following
        FROM occurrences
      ), selected AS (
        SELECT * FROM ranked WHERE groups_seen<=32 AND ordinal<=1000
      )
      SELECT jsonb_agg(checks ORDER BY k) FILTER (WHERE bucket IS NOT NULL) AS checks,
        (SELECT to_jsonb(following) FROM selected ORDER BY k DESC LIMIT 1) AS next
      FROM selected GROUP BY bucket ORDER BY min(ordinal)`,
      values,
    );
    const groups = rows as { checks: T[] | null; next: Position }[];
    const work = groups.flatMap(({ checks }) => (checks ? [checks] : []));
    for (let i = 0; i < work.length; i += 4) {
      const results = await Promise.allSettled(work.slice(i, i + 4).map(run));
      for (const result of results) if (result.status === "rejected") failed(result.reason);
    }
    return groups[0]?.next ?? null;
  }
  async function resume(sweepClient: PostgreSqlClient, group: Context[], pending = false) {
    if (!group.length) return;
    const run = (client: PostgreSqlClient) =>
      pending
        ? publish(client, group[0]!, Math.min(1000, 16 * group.length))
        : wakeTurns(client, group);
    if (configuration.withRuntimeClient) {
      // publish and wakeTurns acquire their own runtime client.
      await run(sweepClient);
    } else await configuration.withClient(run);
  }
  async function sweepPage(
    client: PostgreSqlClient,
    waitingKey: Position,
    dueKey: Position,
    failed: (reason: unknown) => void,
  ) {
    const waitingNext =
      waitingKey &&
      (await page<Context & BrowserScope>(
        client,
        `WITH waiting AS (
        SELECT ARRAY[f.tenant_id,f.session_id,f.message_id] AS k, f.session_id AS "sessionId",f.message_id AS "messageId",f.actor_id AS "actorId",f.principal_id AS "principalId",f.persona_id AS "personaId",
        f.tenant_id AS "tenantId",f.world_id AS "worldId",f.timeline_id AS "timelineId",s.space_id AS "spaceId"
        FROM clockgrove.conversation_turn_fibers f JOIN clockgrove.conversation_sessions s USING(tenant_id,session_id)
        WHERE f.phase='approval_waiting' AND (f.tenant_id,f.session_id,f.message_id)>=($1,$2,$3)
        ORDER BY f.tenant_id,f.session_id,f.message_id LIMIT 1001), participants AS (
        SELECT w.k,w."tenantId",w."worldId",w."timelineId",w."spaceId",w."principalId",w."actorId", c.* FROM waiting w LEFT JOIN LATERAL (
          ${contextQuery}
          WHERE f.tenant_id=w."tenantId" AND f.world_id=w."worldId" AND f.timeline_id=w."timelineId"
          AND s.space_id=w."spaceId" AND f.session_id=w."sessionId" AND f.message_id=w."messageId"
          AND f.actor_id=w."actorId" AND s.actor_id=w."actorId" AND f.principal_id=w."principalId"
          AND f.persona_id=w."personaId" AND s.state='active' AND m.privacy_ceiling->'allowedCategories' ? 'conversation'
          LIMIT 1) c ON true), candidates AS (
        SELECT k, to_jsonb(p)-'k' AS checks, CASE WHEN "sessionId" IS NOT NULL
          THEN jsonb_build_array("tenantId","principalId","personaId","privacyCeiling") END AS bucket
        FROM participants p)`,
        waitingKey,
        (waiting) =>
          resume(
            client,
            waiting.map(({ tenantId, worldId, timelineId, spaceId, ...row }) => ({
              ...row,
              scope: { tenantId, worldId, timelineId, spaceId },
            })),
          ),
        failed,
      ));
    type Check = EffectIntentMetadata & {
      participant: Omit<Context, "scope" | "principalId" | "actorId"> | null;
      failed: boolean;
      recover: boolean;
      disposition: string;
    };
    const dueNext =
      dueKey &&
      (await page<Check>(
        client,
        `WITH due AS (SELECT ${metadataColumns},disposition,
          ARRAY[tenant_id,world_id,timeline_id,effect_id] AS k
          FROM clockgrove.effect_intents i WHERE (tenant_id,world_id,timeline_id,effect_id)>=($2,$3,$4,$5)
          AND (disposition IN ('pending','started') OR EXISTS (
          SELECT 1 FROM clockgrove.agent_runs r JOIN clockgrove.conversation_turn_fibers f ON f.tenant_id=r.tenant_id
            AND f.session_id=r.session_id AND f.message_id=r.input_message_id
          JOIN clockgrove.conversation_sessions s ON s.tenant_id=f.tenant_id AND s.session_id=f.session_id AND s.state='active'
          JOIN clockgrove.world_memberships m ON m.tenant_id=f.tenant_id AND m.world_id=f.world_id
            AND m.timeline_id=f.timeline_id AND m.space_id=s.space_id AND m.principal_id=f.principal_id AND m.persona_id=f.persona_id
            AND m.revoked_at IS NULL AND m.committed_at<=statement_timestamp() AND m.privacy_ceiling->'allowedCategories' ? 'conversation'
          WHERE r.tenant_id=i.tenant_id AND r.run_id=i.run_id AND f.phase='tool_waiting'
        )) ORDER BY tenant_id,world_id,timeline_id,effect_id LIMIT 1001), participants AS (
        SELECT i.*, to_jsonb(c) AS participant, EXISTS (
          SELECT 1 FROM clockgrove.event_dispatches d WHERE d.tenant_id=i."tenantId" AND d.world_id=i."worldId"
          AND d.timeline_id=i."timelineId" AND channel='external-effects' AND payload=jsonb_build_object('effectId',i."effectId")
          AND (status='failed' OR dead_lettered_at IS NOT NULL)) AS failed,
          EXISTS (SELECT 1 FROM clockgrove.effect_attempts a WHERE a.tenant_id=i."tenantId" AND a.world_id=i."worldId"
          AND a.timeline_id=i."timelineId" AND a.effect_id=i."effectId" AND (a.disposition<>'started'
            OR coalesce(heartbeat_at,started_at)<=statement_timestamp()-$1::integer*interval '1 millisecond')) AS recover
        FROM due i LEFT JOIN LATERAL (
          ${contextQuery}
          JOIN clockgrove.agent_runs r ON r.tenant_id=f.tenant_id AND r.session_id=f.session_id AND r.input_message_id=f.message_id
          WHERE r.tenant_id=i."tenantId" AND r.world_id=i."worldId" AND r.timeline_id=i."timelineId" AND r.run_id=i."runId"
          AND f.world_id=i."worldId" AND f.timeline_id=i."timelineId" AND s.space_id=i."spaceId"
          AND f.actor_id=i."actorId" AND s.actor_id=f.actor_id AND f.principal_id=i."principalId"
          AND s.state='active' AND f.phase NOT IN ('completed','failed','cancelled','rejected','abandoned')
          AND m.privacy_ceiling->'allowedCategories' ? 'conversation' LIMIT 1) c ON true)
        , candidates AS (
          SELECT k,to_jsonb(p)-'k' AS checks, CASE
            WHEN disposition='started' AND NOT recover THEN NULL
            WHEN disposition='started' OR (disposition='pending' AND (failed OR participant IS NULL))
              THEN jsonb_build_array('repair',k)
            WHEN participant IS NOT NULL THEN jsonb_build_array("tenantId","principalId",participant->'personaId',participant->'privacyCeiling')
          END AS bucket FROM participants p)`,
        [ATTEMPT_RECONCILIATION_MS, ...dueKey],
        async (due) => {
          const intent = due[0]!;
          if (
            intent.disposition === "started" ||
            (intent.disposition === "pending" && (intent.failed || !intent.participant))
          ) {
            await configuration.withClient(async (runtime) => {
              if (intent.disposition === "pending")
                await failUnsent(
                  runtime,
                  intent,
                  intent.failed ? "queue_failed" : "context_revoked",
                );
              const result = await reconcileStale(runtime, intent, intent.recover);
              if (result?.disposition !== "started") {
                const c = await target(runtime, intent);
                if (c) await wake(runtime, c);
              }
            });
            return;
          }
          const pending: Context[] = [];
          const ready: Context[] = [];
          for (const row of due) {
            if (row.participant) {
              const { tenantId, worldId, timelineId, spaceId, actorId, principalId } = row;
              (row.disposition === "pending" ? pending : ready).push({
                ...row.participant,
                actorId,
                principalId,
                scope: {
                  tenantId: decodeOpaqueId(tenantId, "TenantId"),
                  worldId: decodeOpaqueId(worldId, "WorldId"),
                  timelineId: decodeOpaqueId(timelineId, "TimelineId"),
                  spaceId: decodeOpaqueId(spaceId, "SpaceId"),
                },
              });
            }
          }
          await resume(client, pending, true);
          await resume(client, ready);
        },
        failed,
      ));
    return { waitingNext, dueNext };
  }

  function sweep() {
    let waiting: Position = ["", "", ""];
    let due: Position = ["", "", "", ""];
    let failure: { reason: unknown } | undefined;
    const failed = (reason: unknown) => {
      failure ??= { reason };
    };
    // Each continuation releases the executor and skips exhausted queues.
    const run: ResearchSweep = async () => {
      const next = await configuration.withClient((client) =>
        sweepPage(client, waiting, due, failed),
      );
      waiting = next.waitingNext;
      due = next.dueNext;
      if (waiting || due) return run;
      if (failure) throw failure.reason;
      return undefined;
    };
    return run();
  }
  async function deadLetter(
    message: QueueEnvelope<unknown>,
    failureClass: "malformed" | "inconsistent" | "transient" | "internal",
  ) {
    return configuration.withClient(async (client) => {
      const intent = await new PostgreSqlEffects(client).resolveDispatch(message);
      if (!intent) return;
      await withClientTransaction(client, {}, () =>
        client.query(
          `UPDATE clockgrove.event_dispatches SET dead_letter_class=$5,dead_lettered_at=statement_timestamp()
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND dispatch_id=$4 AND channel='external-effects'`,
          [intent.tenantId, intent.worldId, intent.timelineId, message.messageId, failureClass],
        ),
      );
      await failUnsent(client, intent);
      await reconcileStale(client, intent);
      const c = await target(client, intent);
      if (c) await wake(client, c);
    });
  }
  return {
    policy,
    executeTool,
    approvalState,
    approvalTarget,
    admitApproval,
    retry,
    waitForToolStart,
    toolIntended,
    consumer,
    sweep,
    deadLetter,
  };
}
