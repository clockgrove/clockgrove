import {
  type AuthorizedPersistenceTransaction,
  type CommandLinkRows,
  continuationIdPrefix,
  type InspectedDispatch,
  type InspectedEventOrigin,
  type InspectedSchedule,
  type PersistenceTransactionPort,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type {
  AuthorityDecision,
  AuthorityDecisionId,
  CommandId,
  CommandReceipt,
  EventId,
  SpaceId,
  TimelineId,
  WorldId,
} from "@clockgrove/contracts";
import {
  decodeActorTargetBinding,
  decodeAuthorityDecision,
  decodeCommandReceipt,
  decodeOpaqueId,
} from "@clockgrove/contracts";

import { currentTrace } from "./trace-context.js";

/** Adapter-local structural boundary; provider client types do not leak inward. */
export interface PostgreSqlClient {
  /** Drain a deferred read commit before returning a held connection to idle. */
  releaseRead?(): Promise<void>;
  /** A driver that can submit setup and the first statement under one error boundary. */
  beginFlight?(
    begin: string,
    settings: { text: string; values: string[] }[],
  ): (commit: boolean) => Promise<void>;
  /** Send transaction-local statement parts and their consumer under one Sync. */
  queryWithParts?(
    parts: { text: string; values: string[] }[],
    text: string,
    values: readonly unknown[],
  ): Promise<{ readonly rows: readonly unknown[] }>;
  query(text: string, values?: readonly unknown[]): Promise<{ readonly rows: readonly unknown[] }>;
}

/**
 * Thrown when a transaction starts on a client that already has one in flight. One connection runs
 * one transaction: a second caller's statements and authorization settings would land inside the
 * first caller's transaction. Give each request its own client.
 */
export class ConcurrentClientTransactionError extends Error {
  override readonly name = "ConcurrentClientTransactionError";
  constructor() {
    super("PostgreSQL client already has a transaction in flight; use one client per request");
  }
}

/** The most steps of one order a command's links read: every room both ways and its holds, twice over. */
const ORDER_STEPS_READ = 512;

const inFlight = new WeakSet<PostgreSqlClient>();

// Only the short-lived client handed to the projection can join its snapshot.
// Visitor authorization takes membership locks, so READ ONLY is insufficient.
const projections = new WeakMap<PostgreSqlClient, RuntimeAuthorizationContext>();

function checkProjection(client: PostgreSqlClient, authority?: RuntimeAuthorizationContext) {
  const projection = projections.get(client);
  if (!projection) return false;
  if (
    !authority ||
    authority.tenantId !== projection.tenantId ||
    authority.principalId !== projection.principalId ||
    authority.callerKind !== projection.callerKind ||
    authority.authentication?.method !== projection.authentication?.method ||
    JSON.stringify(authority.privacyCeiling) !== JSON.stringify(projection.privacyCeiling)
  )
    throw new Error("Visitor snapshot authority changed");
  return true;
}

export function withVisitorSnapshot<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  read: (scoped: PostgreSqlClient) => Promise<T>,
) {
  return visitorSnapshot(client, authorization, read);
}

type OptionalReport = <R>(report: () => Promise<R>) => Promise<R | undefined>;

/** History and news may race another device's cursor write. Restart the entire
 * projection from a fresh cut, including its membership checks. Only database
 * work and repeatable reads belong here. Allow one retry each for a look and
 * a simultaneous feed acknowledgement, then surface persistent contention. */
export async function withHistorySnapshot<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  read: (scoped: PostgreSqlClient, optional: OptionalReport) => Promise<T>,
) {
  for (let retries = 0; ; retries++) {
    try {
      return await visitorSnapshot(client, authorization, read);
    } catch (error) {
      if (retries >= 2 || (error as { code?: unknown } | null)?.code !== "40001") throw error;
    }
  }
}

function visitorSnapshot<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  read: (scoped: PostgreSqlClient, optional: OptionalReport) => Promise<T>,
) {
  return withClientTransaction(
    client,
    { authorization, begin: "BEGIN ISOLATION LEVEL REPEATABLE READ" },
    async () => {
      // A route may translate a database error into a refusal or omit a
      // decoration. Preserve the first failure even if cleanup raises 25P02.
      let failure: unknown;
      const scoped: PostgreSqlClient = {
        query(sql, values) {
          if (!projections.has(scoped)) throw new Error("Closed visitor snapshot");
          return client.query(sql, values).catch((error: unknown) => {
            failure ??= error;
            throw error;
          });
        },
      };
      projections.set(scoped, authorization);
      try {
        const value = await read(scoped, async (report) => {
          if (failure) throw failure;
          await client.query("SAVEPOINT away_report");
          try {
            const result = await report();
            if (failure) throw failure;
            return result;
          } catch {
            // COMMIT releases the savepoint on success. Recovery must
            // itself succeed before the joining look can be delivered.
            await client.query("ROLLBACK TO SAVEPOINT away_report");
            failure = undefined;
            return undefined;
          }
        });
        if (failure) throw failure;
        return value;
      } catch (error) {
        throw failure ?? error;
      } finally {
        projections.delete(scoped);
      }
    },
  );
}

interface CommandGroup {
  readonly authorization: RuntimeAuthorizationContext;
  readonly committed: Array<() => Promise<void>>;
  failed: boolean;
}
const commandGroups = new WeakMap<PostgreSqlClient, CommandGroup>();

/** Run sequential ordinary journal operations as one database transaction. Only the scoped
 * client can join it. An error in any step prevents a commit even if a caller catches it. */
export async function withAtomicWorldCommands<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  operation: (scoped: PostgreSqlClient) => Promise<T>,
): Promise<T> {
  const group: CommandGroup = { authorization, committed: [], failed: false };
  let active = true;
  const scoped: PostgreSqlClient = {
    query: (sql, values) => {
      if (!active) throw new Error("closed world command transaction");
      return client.query(sql, values);
    },
  };
  const result = await withClientTransaction(client, { authorization }, async () => {
    commandGroups.set(scoped, group);
    try {
      const value = await operation(scoped);
      if (group.failed) throw new Error("a world command in the transaction failed");
      return value;
    } finally {
      active = false;
      commandGroups.delete(scoped);
    }
  });
  for (const effect of group.committed) await effect();
  return result;
}

/** Whether the client is a scoped client of `withAtomicWorldCommands`, whose statements commit
 * only with the whole group. */
export function joinsWorldCommandGroup(client: PostgreSqlClient): boolean {
  return commandGroups.has(client);
}

/** Journal hints and simulated reply loss must observe a committed database state. */
export async function afterWorldCommandCommit(
  client: PostgreSqlClient,
  action: () => Promise<void>,
) {
  const group = commandGroups.get(client);
  if (group) group.committed.push(action);
  else await action();
}

export interface ClientTransactionOptions {
  /** Installed as transaction-local settings right after BEGIN. */
  readonly authorization?: RuntimeAuthorizationContext;
  /** Additional transaction-local settings, installed before authorization. */
  readonly settings?: Readonly<Record<string, string>>;
  /** The opening statement, for an isolation level or access mode. */
  readonly begin?: string;
}

/**
 * Every adapter transaction goes through here. It refuses, before sending anything, to start while
 * the same client has a transaction open, and rolls back anything that does not commit.
 */
export async function withClientTransaction<T>(
  client: PostgreSqlClient,
  options: ClientTransactionOptions,
  operation: () => Promise<T>,
): Promise<T> {
  if (inFlight.has(client)) throw new ConcurrentClientTransactionError();
  const projection = projections.get(client);
  const authority = options.authorization;
  // Scene readers may retain the same credentials or drop them when narrowing.
  // Restore the outer settings before another projection uses the connection.
  if (
    projection &&
    authority &&
    ((!authority.callerKind && !authority.authentication) ||
      (authority.callerKind === projection.callerKind &&
        authority.authentication?.method === projection.authentication?.method &&
        JSON.stringify(authority.privacyCeiling) !== JSON.stringify(projection.privacyCeiling))) &&
    authority.tenantId === projection.tenantId &&
    authority.principalId === projection.principalId &&
    authority.privacyCeiling.allowedCategories.length === 1 &&
    authority.privacyCeiling.allowedCategories[0] === "public_scene" &&
    projection.privacyCeiling.allowedCategories.includes("public_scene") &&
    !options.settings
  ) {
    inFlight.add(client);
    try {
      await installAuthorization(client, authority);
      try {
        return await operation();
      } finally {
        await installAuthorization(client, projection);
      }
    } finally {
      inFlight.delete(client);
    }
  }
  if (checkProjection(client, options.authorization)) {
    if (options.settings) throw new Error("Visitor snapshot settings changed");
    inFlight.add(client);
    try {
      return await operation();
    } finally {
      inFlight.delete(client);
    }
  }
  const group = commandGroups.get(client);
  const setup = [];
  const entries = Object.entries(options.settings ?? {});
  if (entries.length)
    setup.push({
      text: `SELECT ${entries.map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`).join(", ")}`,
      values: entries.flat(),
    });
  if (options.authorization) setup.push(authorizationStatement(options.authorization));
  inFlight.add(client);
  if (group) {
    try {
      if (group.failed) throw new Error("aborted world command transaction");
      const previousApplicationName =
        group.authorization.correlationId === undefined &&
        options.authorization?.correlationId !== undefined
          ? ((await client.query("SHOW application_name")).rows[0] as { application_name: string })
          : undefined;
      for (const { text, values } of setup) await client.query(text, values);
      const value = await operation();
      // A world owner read may have narrowed or temporarily elevated its own authority.
      await installAuthorization(client, group.authorization);
      if (previousApplicationName !== undefined) {
        await client.query("SELECT set_config('application_name', $1, true)", [
          previousApplicationName.application_name,
        ]);
      }
      return value;
    } catch (error) {
      group.failed = true;
      throw error;
    } finally {
      inFlight.delete(client);
    }
  }
  let finish: ReturnType<NonNullable<PostgreSqlClient["beginFlight"]>> | undefined;
  let committed = false;
  try {
    if (client.beginFlight) {
      finish = client.beginFlight(options.begin ?? "BEGIN", setup);
    } else {
      await client.query(options.begin ?? "BEGIN");
      for (const { text, values } of setup) await client.query(text, values);
    }
    const value = await operation();
    if (finish) await finish(true);
    else await client.query("COMMIT");
    committed = true;
    return value;
  } finally {
    if (!committed)
      await (finish ? finish(false) : client.query("ROLLBACK")).catch(() => undefined);
    inFlight.delete(client);
  }
}

/** A statement that installs its own authority must own the connection. */
export async function withClientStatement(
  client: PostgreSqlClient,
  statement: string,
  values: readonly unknown[],
): Promise<{ readonly rows: readonly unknown[] }> {
  if (inFlight.has(client) || commandGroups.has(client))
    throw new ConcurrentClientTransactionError();
  inFlight.add(client);
  try {
    return await client.query(statement, values);
  } finally {
    inFlight.delete(client);
  }
}

/**
 * Installs the authority in one statement: every transaction pays its round trips on the request's
 * path. A reinstalled authorization never carries an owner step (`asWorldOwner`, issue 1236) over.
 */
export async function installAuthorization(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
): Promise<void> {
  const { text, values } = authorizationStatement(authorization);
  await client.query(text, values);
}

/** Correlate the protected scan with the materialized caller so row security sees
 * the transaction-local settings even on a newly opened connection. The first
 * output of authorizationStatement is the tenant installed by set_config. */
export function authorizedRead(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  select: string,
  values: readonly unknown[],
  wrap?: (protectedRead: string) => string,
) {
  checkProjection(client, authorization);
  const setup = authorizationStatement(authorization);
  const settings = setup.text.replace(
    /\$(\d+)/gu,
    (_, index: string) => "$" + (values.length + Number(index)),
  );
  const read = `SELECT protected.* FROM caller CROSS JOIN LATERAL (
   ${select} OFFSET 0
 ) AS protected`;
  return withClientStatement(
    client,
    `WITH caller(tenant) AS MATERIALIZED (${settings}) ${wrap ? wrap(read) : read}`,
    [...values, ...setup.values],
  );
}

function authorizationStatement(authorization: RuntimeAuthorizationContext) {
  const authority = [
    authorization.tenantId,
    authorization.principalId,
    JSON.stringify(authorization.privacyCeiling),
    authorization.callerKind ?? "",
    authorization.authentication?.method ?? "",
  ];
  const traceId = currentTrace()?.traceId;
  const correlation = authorization.correlationId;
  if (correlation !== undefined) authority.push(correlation);
  if (traceId !== undefined) authority.push(traceId);
  return {
    text: `SELECT set_config('app.tenant_id', $1, true), set_config('app.principal_id', $2, true),
            set_config('app.privacy_ceiling', $3, true), set_config('app.world_step', '', true),
            set_config('app.world_step_timeline', '', true),
            set_config('app.caller_kind', $4, true), set_config('app.authentication_method', $5, true)${
              correlation === undefined ? "" : ", set_config('application_name', $6, true)"
            }${traceId === undefined ? "" : `, set_config('app.trace_id', $${authority.length}, true)`}`,
    values: authority,
  };
}

export class PostgreSqlPersistenceTransactionPort implements PersistenceTransactionPort {
  constructor(private readonly client: PostgreSqlClient) {}

  withAuthorization<TResult>(
    authorization: RuntimeAuthorizationContext,
    operation: (transaction: AuthorizedPersistenceTransaction) => Promise<TResult>,
  ): Promise<TResult> {
    return withClientTransaction(this.client, { authorization }, () =>
      operation(new PostgreSqlAuthorizedTransaction(this.client, authorization)),
    );
  }
}

const ISO_UTC = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

class PostgreSqlAuthorizedTransaction implements AuthorizedPersistenceTransaction {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
  ) {}

  async getCommandReceipt(commandId: CommandId): Promise<CommandReceipt | undefined> {
    const result = await this.client.query(
      `SELECT provenance, tenant_id, command_id, request_hash, status, target_address,
              attribution, action_id, correlation_id, trace_id, causation_id, expected,
              authority_decision_id, canonical_event_ids, result,
              to_char(created_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS created_at,
              to_char(committed_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS committed_at,
              to_char(failed_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS failed_at
         FROM clockgrove.command_receipts
        WHERE tenant_id = $1 AND command_id = $2`,
      [this.authorization.tenantId, commandId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : decodeReceiptRow(row);
  }

  /** Of an attempt in the player's own words, only that it was one: the ruling's evidence stays here. */
  async getAuthorityDecision(
    authorityDecisionId: AuthorityDecisionId,
  ): Promise<AuthorityDecision | undefined> {
    const result = await this.client.query(
      `SELECT authority_decision_id, outcome, tenant_id, world_id, timeline_id, command_id,
              action_id, attribution, reason_code,
              CASE WHEN inputs ? 'referee' THEN inputs - 'referee' || '{"ownWords":"redacted"}'
                ELSE inputs END AS inputs,
              to_char(decided_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS decided_at
         FROM clockgrove.authority_decisions
        WHERE tenant_id = $1 AND authority_decision_id = $2`,
      [this.authorization.tenantId, authorityDecisionId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : decodeDecisionRow(row);
  }

  /**
   * Each query names the installed tenant so it uses its tenant-leading index; RLS still filters
   * tenant and privacy class. Schedules are a primary-key prefix scan of one timeline, and chunk
   * children a scan of the tenant's receipts; neither has an index (no Wave 2 reader measures one).
   */
  async getCommandLinks(commandId: CommandId, timelineId: TimelineId): Promise<CommandLinkRows> {
    const tenantId = this.authorization.tenantId;
    const routed = await this.client.query(
      `SELECT routed_space_id FROM clockgrove.command_receipts WHERE tenant_id = $1 AND command_id = $2`,
      [tenantId, commandId],
    );
    const routedSpace = routed.rows[0] && columns(routed.rows[0], "routed space").routed_space_id;
    const spans = await this.client.query(
      `SELECT timeline_id, partition_id, space_id, min(partition_sequence)::text AS first,
              max(partition_sequence)::text AS last,
              bool_or(EXISTS (SELECT FROM clockgrove.taken_back AS gone
                WHERE gone.tenant_id = event.tenant_id AND gone.timeline_id = event.timeline_id
                  AND gone.partition_id = event.partition_id AND gone.through_sequence >= event.partition_sequence
                  AND gone.after_sequence < event.partition_sequence)) AS taken_back,
              (SELECT array_agg(DISTINCT answer.command_id) FROM clockgrove.journal_events AS sent
                 JOIN clockgrove.journal_events AS answer
                   ON answer.tenant_id = sent.tenant_id AND answer.causation_id = sent.event_id
                WHERE sent.tenant_id = $1 AND sent.command_id = $2
                  AND sent.event_type IN ('place.departed', 'place.refused')
                  AND answer.event_type IN ('place.arrived', 'place.refused', 'place.returned')) AS answers
         FROM clockgrove.journal_events AS event WHERE tenant_id = $1 AND command_id = $2
        GROUP BY timeline_id, partition_id, space_id`,
      [tenantId, commandId],
    );
    if (spans.rows.length > 1) throw new TypeError("a command's events span one partition");
    const span = spans.rows[0] === undefined ? undefined : columns(spans.rows[0], "event span");
    const schedules = await this.client.query(
      `SELECT schedule_id, idempotency_key, kind, due_at::text AS due_at, status,
              scheduled_by_command_id, completed_by_command_id
         FROM clockgrove.partition_schedules
        WHERE tenant_id = $1 AND timeline_id = $2
          AND $3 IN (scheduled_by_command_id, completed_by_command_id)
        ORDER BY due_at, schedule_id, idempotency_key`,
      [tenantId, timelineId, commandId],
    );
    const dispatches = await this.client.query(
      `SELECT dispatch.dispatch_id, dispatch.event_id, dispatch.channel, dispatch.status,
              dispatch.attempts, dispatch.last_error_class,
              to_char(dispatch.settled_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS settled_at
         FROM clockgrove.journal_events AS event
         JOIN clockgrove.event_dispatches AS dispatch USING (tenant_id, event_id)
        WHERE event.tenant_id = $1 AND event.command_id = $2
        ORDER BY event.partition_sequence, dispatch.channel`,
      [tenantId, commandId],
    );
    // Chunk IDs are trusted (clients cannot use the namespace) and numbered from 1 without gaps, so
    // the walk is one primary-key lookup per chunk, and one more for each undo that may have had it
    // run again.
    const chunks = await this.client.query(
      `WITH RECURSIVE ran (line, suffix) AS (
         SELECT 0::bigint, '' UNION ALL SELECT one.line, '/' || one.line FROM clockgrove.undo_lines AS world
           CROSS JOIN LATERAL generate_series(1, world.line) AS one(line)
          WHERE world.tenant_id = $1 AND world.timeline_id = $3
       ), chunk (n, ids) AS (
         SELECT 0, ARRAY[$2::text]
         UNION ALL
         SELECT chunk.n + 1, found.ids FROM chunk CROSS JOIN LATERAL (
           SELECT array_agg(receipt.command_id ORDER BY ran.line) AS ids
             FROM ran JOIN clockgrove.command_receipts AS receipt
               ON receipt.tenant_id = $1 AND receipt.command_id = $2 || (chunk.n + 1)::text || ran.suffix
         ) AS found
          WHERE chunk.ids IS NOT NULL
       )
       SELECT one.command_id FROM chunk CROSS JOIN LATERAL unnest(chunk.ids) WITH ORDINALITY AS one(command_id, nth)
        WHERE chunk.n > 0 ORDER BY chunk.n, one.nth`,
      [tenantId, continuationIdPrefix(commandId), timelineId],
    );
    // Every step of an order cites its giving, whoever's command committed it. The last ones are read,
    // which say where it stopped.
    const steps = await this.client.query(
      `SELECT event_id, partition_id, partition_sequence::text AS sequence, payload
         FROM clockgrove.events
        WHERE tenant_id = $1 AND causation_id = $2 AND timeline_id = $3
          AND event_type LIKE 'order.%' AND privacy_class = 'public_scene'
        ORDER BY partition_sequence DESC LIMIT ${ORDER_STEPS_READ}`,
      [tenantId, `${commandId}:event:0`, timelineId],
    );
    return {
      ...(typeof routedSpace === "string"
        ? { routedSpaceId: decodeOpaqueId(routedSpace, "SpaceId") }
        : {}),
      ...(span === undefined
        ? {}
        : {
            eventSpan: {
              timelineId: decodeOpaqueId(span.timeline_id, "TimelineId"),
              partitionId: decodeOpaqueId(span.partition_id, "PartitionId"),
              spaceId: decodeOpaqueId(span.space_id, "SpaceId"),
              from: BigInt(String(span.first)),
              to: BigInt(String(span.last)),
              ...(span.taken_back === true && { takenBack: true as const }),
            },
          }),
      answers: ((span?.answers ?? []) as readonly unknown[]).map((id) =>
        decodeOpaqueId(id, "CommandId"),
      ),
      schedules: schedules.rows.map(decodeScheduleLinkRow),
      dispatches: dispatches.rows.map(decodeDispatchLinkRow),
      chunkChildren: chunks.rows.map((row) =>
        decodeOpaqueId(columns(row, "chunk").command_id, "CommandId"),
      ),
      orderSteps: [...steps.rows].reverse().map((value) => {
        const row = columns(value, "order step");
        return {
          eventId: decodeOpaqueId(row.event_id, "EventId"),
          partitionId: decodeOpaqueId(row.partition_id, "PartitionId"),
          partitionSequence: BigInt(String(row.sequence)),
          payload: row.payload,
        };
      }),
    };
  }

  /** One lookup on the events' `(tenant_id, event_id)` key; RLS filters the privacy class. */
  async getEventCommand(eventId: EventId): Promise<InspectedEventOrigin | undefined> {
    const result = await this.client.query(
      `SELECT command_id, world_id, timeline_id, space_id FROM clockgrove.journal_events
        WHERE tenant_id = $1 AND event_id = $2`,
      [this.authorization.tenantId, eventId],
    );
    const row = result.rows[0] === undefined ? undefined : columns(result.rows[0], "event origin");
    return row === undefined
      ? undefined
      : {
          commandId: decodeOpaqueId(row.command_id, "CommandId"),
          worldId: decodeOpaqueId(row.world_id, "WorldId"),
          timelineId: decodeOpaqueId(row.timeline_id, "TimelineId"),
          spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
        };
  }

  /** A primary-key prefix scan of one timeline, as `getCommandLinks`' schedule read. */
  async getSchedule(
    scope: {
      readonly worldId: WorldId;
      readonly timelineId: TimelineId;
      readonly spaceId: SpaceId;
    },
    scheduleId: string,
    idempotencyKey: string,
  ): Promise<InspectedSchedule | undefined> {
    const result = await this.client.query(
      `SELECT schedule_id, idempotency_key, kind, due_at::text AS due_at, status,
              scheduled_by_command_id, completed_by_command_id
         FROM clockgrove.partition_schedules
        WHERE tenant_id = $1 AND timeline_id = $2 AND world_id = $3 AND space_id = $4
          AND schedule_id = $5 AND idempotency_key = $6`,
      [
        this.authorization.tenantId,
        scope.timelineId,
        scope.worldId,
        scope.spaceId,
        scheduleId,
        idempotencyKey,
      ],
    );
    if (result.rows.length > 1) throw new TypeError("a schedule row is unique in its space");
    return result.rows[0] === undefined ? undefined : decodeScheduleLinkRow(result.rows[0]);
  }
}

export function decodeScheduleLinkRow(value: unknown): InspectedSchedule {
  const row = columns(value, "schedule link");
  const status = row.status;
  if (status !== "pending" && status !== "done") {
    throw new TypeError("PostgreSQL returned a malformed schedule status");
  }
  return {
    scheduleId: String(row.schedule_id),
    idempotencyKey: String(row.idempotency_key),
    kind: String(row.kind),
    dueAt: BigInt(String(row.due_at)),
    status,
    scheduledBy: decodeOpaqueId(row.scheduled_by_command_id, "CommandId"),
    ...(row.completed_by_command_id === null
      ? {}
      : { completedBy: decodeOpaqueId(row.completed_by_command_id, "CommandId") }),
  };
}

function decodeDispatchLinkRow(value: unknown): InspectedDispatch {
  const row = columns(value, "dispatch link");
  if (typeof row.attempts !== "number") {
    throw new TypeError("PostgreSQL returned a malformed dispatch attempt count");
  }
  return {
    dispatchId: String(row.dispatch_id),
    eventId: decodeOpaqueId(row.event_id, "EventId"),
    channel: String(row.channel),
    status: String(row.status),
    attempts: row.attempts,
    ...(row.last_error_class === null ? {} : { lastErrorClass: String(row.last_error_class) }),
    ...(row.settled_at === null ? {} : { settledAt: String(row.settled_at) }),
  };
}

function columns(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`PostgreSQL returned a malformed ${what}`);
  }
  return value as Record<string, unknown>;
}

/** Maps a stored receipt row to the CommandReceipt v1 shape and decodes it. */
export function decodeReceiptRow(value: unknown): CommandReceipt {
  const row = columns(value, "command receipt");
  const target = columns(row.target_address, "command receipt target");
  const status = row.status;
  const decided = status === "committed" || status === "rejected";
  const present = (key: string, item: unknown) =>
    item === null || item === undefined ? {} : { [key]: item };
  return decodeCommandReceipt(
    {
      version: 1,
      provenance: row.provenance,
      tenantId: row.tenant_id,
      commandId: row.command_id,
      requestHash: row.request_hash,
      status,
      target,
      ...present("attribution", row.attribution),
      ...present("actionId", row.action_id),
      correlationId: row.correlation_id,
      traceId: row.trace_id,
      ...present("causationId", row.causation_id),
      expected: row.expected,
      ...present("authorityDecisionId", row.authority_decision_id),
      committedEventIds: row.canonical_event_ids,
      ...(decided ? { result: row.result } : {}),
      createdAt: row.created_at,
      ...present("committedAt", row.committed_at),
      ...present("failedAt", row.failed_at),
    },
    decodeActorTargetBinding({
      tenantId: target.tenantId,
      worldId: target.worldId,
      timelineId: target.timelineId,
      kind: target.kind,
      id: target.id,
    }),
  );
}

/** Maps a stored decision row to the AuthorityDecision v1 shape and decodes it. */
export function decodeDecisionRow(value: unknown): AuthorityDecision {
  const row = columns(value, "authority decision");
  return decodeAuthorityDecision({
    version: 1,
    authorityDecisionId: row.authority_decision_id,
    outcome: row.outcome,
    tenantId: row.tenant_id,
    worldId: row.world_id,
    timelineId: row.timeline_id,
    commandId: row.command_id,
    actionId: row.action_id,
    attribution: row.attribution,
    inputs: row.inputs,
    ...(row.reason_code === null || row.reason_code === undefined
      ? {}
      : { reasonCode: row.reason_code }),
    decidedAt: row.decided_at,
  });
}
