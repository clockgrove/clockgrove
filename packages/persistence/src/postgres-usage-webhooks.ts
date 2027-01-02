import {
  InspectorRateLimitedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { BrowserScope, PrincipalId, TenantId, UsageEvent } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

type Row = Record<string, unknown>;

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** One webhook: the space and the principal who registered it. */
export interface UsageWebhookKey {
  readonly tenantId: string;
  readonly principalId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
}

export interface ClaimedUsageWebhook {
  readonly sink: "live" | "preview";
  readonly leaseUntil: string;
  readonly webhookId: string;
  readonly url: string;
  /** The sequence of the last event already delivered. */
  readonly deliveredThrough: string;
  /**
   * After a refused post, the last sequence it carried: the retry re-sends exactly that range, so it
   * is the same message under the same `webhook-id`. `null` when no post is waiting for a retry.
   */
  readonly retryThrough: string | null;
}

export type UsageWebhookOutcome =
  /** Every event up to `through` was delivered; `null` when there was none to send. */
  | { readonly delivered: true; readonly through: string | null }
  /** `status` is `http_<code>`, `timeout` or `network`; `through` is the refused post's last sequence. */
  | { readonly delivered: false; readonly status: string; readonly through: string };

/** The sweep acts as the registrar: row-level security then holds it to what they may read. */
export function usageWebhookAuthorization(key: UsageWebhookKey): RuntimeAuthorizationContext {
  return {
    tenantId: key.tenantId as TenantId,
    principalId: key.principalId as PrincipalId,
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  };
}

/**
 * Usage webhooks (0083): registration, the due-webhook scan, and the cursor and retry state of a
 * delivery. Every read and write runs as the registrar under row-level security.
 */
export class PostgreSqlUsageWebhooks {
  constructor(private readonly client: PostgreSqlClient) {}

  /** The registrar's persisted timeline selects the sink before any live signer is needed. */
  async callbackSink(authorization: RuntimeAuthorizationContext, scope: BrowserScope) {
    const [row] = await this.within(authorization, (query) =>
      query(
        "SELECT kind='live' AS live FROM clockgrove.timelines WHERE (tenant_id,world_id,timeline_id)=($1,$2,$3)",
        [scope.tenantId, scope.worldId, scope.timelineId],
      ),
    );
    return row?.live === true ? ("live" as const) : ("preview" as const);
  }

  /**
   * Registers or replaces the webhook, keeping its ID and cursor; `null` disables it. A new
   * webhook, or a disabled one enabled again, starts its cursor at the space's newest usage event,
   * so it posts only usage from then on (earlier usage is the query's). The
   * `usage-webhook` audit row (`auditEntry`: the URL's origin or `disabled`) is written in the same
   * transaction, so a registration never happens without its audit row. Audit rows are kept 90 days
   * (`record_inspector_access`); the webhook row is kept for the world's life.
   */
  async register(
    authorization: RuntimeAuthorizationContext,
    scope: BrowserScope,
    url: string | null,
    auditEntry: string,
  ): Promise<string> {
    const found = await this.within(authorization, async (query) => {
      const rows = await query(
        `INSERT INTO clockgrove.usage_webhooks
           (tenant_id, world_id, timeline_id, space_id, principal_id, webhook_id, url,
            delivered_through)
         VALUES ($1, $2, $3, $4, $5, gen_random_uuid()::text, $6,
           (SELECT coalesce(max(sequence), 0) FROM clockgrove.usage_events
             WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4))
         ON CONFLICT (tenant_id, world_id, timeline_id, space_id, principal_id) DO UPDATE
           SET url = excluded.url,
               delivered_through = CASE
                 WHEN usage_webhooks.url IS NULL AND excluded.url IS NOT NULL
                   THEN excluded.delivered_through
                 ELSE usage_webhooks.delivered_through END,
               retry_through = CASE
                 WHEN usage_webhooks.url IS NULL AND excluded.url IS NOT NULL THEN NULL
                 ELSE usage_webhooks.retry_through END,
               attempts = 0, next_attempt_at = statement_timestamp(),
               last_status = NULL, updated_at = statement_timestamp()
         RETURNING webhook_id`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          authorization.principalId,
          url,
        ],
      );
      await query(
        "SELECT clockgrove.record_inspector_access($1, $2, $3, NULL, 'allow', 'served', 'usage-webhook', $4)",
        [scope.worldId, scope.timelineId, scope.spaceId, auditEntry],
      );
      return rows;
    }).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === "CG013") throw new InspectorRateLimitedError();
      throw error;
    });
    return String(found[0]?.webhook_id);
  }

  /** Webhooks whose turn has come, the longest-waiting first. */
  async due(limit: number, previewOnly = false): Promise<UsageWebhookKey[]> {
    const found = await this.client.query(
      "SELECT tenant_id, principal_id, world_id, timeline_id, space_id FROM clockgrove.due_usage_webhooks($1,$2)",
      [limit, previewOnly],
    );
    return (found.rows as Row[]).map((row) => ({
      tenantId: String(row.tenant_id),
      principalId: String(row.principal_id),
      worldId: String(row.world_id),
      timelineId: String(row.timeline_id),
      spaceId: String(row.space_id),
    }));
  }

  /**
   * Takes the webhook for `leaseMs` unless another sweep holds it, it is not yet due, or its
   * registrar lost `runtime:usage-webhook` or the membership's `operator_evidence` ceiling since the
   * due listing.
   */
  async claim(key: UsageWebhookKey, leaseMs: number): Promise<ClaimedUsageWebhook | null> {
    const found = await this.within(usageWebhookAuthorization(key), (query) =>
      query(
        `UPDATE clockgrove.usage_webhooks
            SET lease_until = statement_timestamp() + make_interval(secs => $6::double precision / 1000)
          WHERE ${KEY} AND url IS NOT NULL AND next_attempt_at <= statement_timestamp()
            AND (lease_until IS NULL OR lease_until <= statement_timestamp())
        RETURNING webhook_id, url, lease_until::text AS lease_until,
                  EXISTS(SELECT FROM clockgrove.timelines t WHERE (t.tenant_id,t.world_id,t.timeline_id)=($1,$2,$3) AND t.kind='live') AS live,
                  delivered_through::text AS delivered_through,
                  retry_through::text AS retry_through`,
        [...keyValues(key), leaseMs],
      ),
    ).catch(notDue);
    const row = found[0];
    return row === undefined
      ? null
      : {
          leaseUntil: String(row.lease_until),
          sink: row.live === true ? "live" : "preview",
          webhookId: String(row.webhook_id),
          url: String(row.url),
          deliveredThrough: String(row.delivered_through),
          retryThrough: nullable(row.retry_through),
        };
  }

  /** The space's usage events after the cursor, up to `through` when set, in sequence order. */
  async pending(
    key: UsageWebhookKey,
    deliveredThrough: string,
    limit: number,
    through: string | null = null,
  ): Promise<UsageEvent[]> {
    const rows = await this.within(usageWebhookAuthorization(key), (query) =>
      query(
        `SELECT event_id, sequence::text AS sequence, world_id, timeline_id, space_id, category,
                source, resource, status, outcome_code, principal_id, persona_id, actor_id,
                session_id, run_id, root_run_id, quantities,
                to_char(occurred_at AT TIME ZONE 'UTC', ${ISO}) AS occurred_at,
                world_time::text AS world_time
           FROM clockgrove.usage_events AS e
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4
            AND sequence > $5::bigint AND ($7::bigint IS NULL OR sequence <= $7::bigint)
          ORDER BY e.sequence LIMIT $6`,
        [key.tenantId, key.worldId, key.timelineId, key.spaceId, deliveredThrough, limit, through],
      ),
    );
    return rows.map(eventOf);
  }

  /** Persist one bounded fixture receipt and advance its cursor together. A late retry can never overwrite a newer receipt. */
  async settlePreview(
    key: UsageWebhookKey,
    claim: ClaimedUsageWebhook,
    through: string,
    messageId: string,
    eventIds: readonly string[],
  ) {
    const rows = await this.within(usageWebhookAuthorization(key), (query) =>
      query(
        `UPDATE clockgrove.usage_webhooks
          SET preview_receipt=jsonb_build_object('sink','preview','messageId',$9::text,'eventIds',$10::jsonb),
              delivered_through=$8::bigint, retry_through=NULL, attempts=0, last_status='preview_delivered',
              next_attempt_at=statement_timestamp(),lease_until=NULL,updated_at=statement_timestamp()
        WHERE ${KEY} AND webhook_id=$6 AND delivered_through=$7::bigint AND delivered_through<$8::bigint
          AND lease_until=$12::timestamptz AND lease_until>statement_timestamp() AND url=$11
          AND NOT EXISTS(SELECT FROM clockgrove.timelines t WHERE (t.tenant_id,t.world_id,t.timeline_id)=($1,$2,$3) AND t.kind='live')
        RETURNING webhook_id`,
        [
          ...keyValues(key),
          claim.webhookId,
          claim.deliveredThrough,
          through,
          messageId,
          JSON.stringify(eventIds),
          claim.url,
          claim.leaseUntil,
        ],
      ),
    ).catch(notDue);
    return rows.length === 1;
  }

  /** Release only this claim, preserving the last delivered page and its outcome. */
  async release(key: UsageWebhookKey, claim: ClaimedUsageWebhook) {
    await this.within(usageWebhookAuthorization(key), (query) =>
      query(
        `UPDATE clockgrove.usage_webhooks SET lease_until=NULL
          WHERE ${KEY} AND webhook_id=$6 AND lease_until=$7::timestamptz`,
        [...keyValues(key), claim.webhookId, claim.leaseUntil],
      ),
    ).catch(notDue);
  }

  /**
   * Records a delivery's end and releases the lease. A registrar who lost `runtime:usage-webhook`
   * or the `operator_evidence` ceiling since the due listing changes nothing: the cursor stays and
   * the lease runs out. Success moves the cursor and is due again at once; failure keeps the cursor,
   * records the refused post's last sequence for the retry and waits 2^attempts seconds, at most 300.
   */
  async settle(key: UsageWebhookKey, outcome: UsageWebhookOutcome): Promise<void> {
    const authorization = usageWebhookAuthorization(key);
    await this.within(authorization, (query) =>
      outcome.delivered
        ? query(
            `UPDATE clockgrove.usage_webhooks
                SET delivered_through = coalesce($6::bigint, delivered_through),
                    retry_through = NULL, attempts = 0,
                    next_attempt_at = statement_timestamp(), last_status = 'delivered',
                    lease_until = NULL, updated_at = statement_timestamp()
              WHERE ${KEY}`,
            [...keyValues(key), outcome.through],
          )
        : query(
            `UPDATE clockgrove.usage_webhooks
                SET attempts = attempts + 1, retry_through = $7::bigint,
                    next_attempt_at = statement_timestamp()
                      + make_interval(secs => least(power(2, least(attempts + 1, 9)), 300)),
                    last_status = $6, lease_until = NULL, updated_at = statement_timestamp()
              WHERE ${KEY}`,
            [...keyValues(key), outcome.status, outcome.through],
          ),
    ).catch(notDue);
  }

  private within(
    authorization: RuntimeAuthorizationContext,
    operation: (
      query: (text: string, values: readonly unknown[]) => Promise<Row[]>,
    ) => Promise<Row[]>,
  ): Promise<Row[]> {
    return withClientTransaction(this.client, { authorization }, () =>
      operation(async (text, values) => (await this.client.query(text, values)).rows as Row[]),
    );
  }
}

/**
 * Row-level security refused the update (`42501`): the registrar lost `runtime:usage-webhook` or
 * the membership's `operator_evidence` ceiling after the due listing, so the webhook is no longer due. It changes nothing, as an unlisted one would.
 */
function notDue(error: unknown): Row[] {
  if ((error as { code?: unknown }).code === "42501") return [];
  throw error;
}

const KEY =
  "tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4 AND principal_id = $5";

function keyValues(key: UsageWebhookKey): string[] {
  return [key.tenantId, key.worldId, key.timelineId, key.spaceId, key.principalId];
}

function eventOf(row: Row): UsageEvent {
  return {
    eventId: String(row.event_id),
    sequence: String(row.sequence),
    worldId: String(row.world_id),
    timelineId: String(row.timeline_id),
    spaceId: String(row.space_id),
    category: row.category as UsageEvent["category"],
    source: row.source as UsageEvent["source"],
    resource: nullable(row.resource),
    status: String(row.status),
    outcomeCode: nullable(row.outcome_code),
    principalId: String(row.principal_id),
    personaId: nullable(row.persona_id),
    actorId: String(row.actor_id),
    sessionId: String(row.session_id),
    runId: nullable(row.run_id),
    rootRunId: nullable(row.root_run_id),
    quantities: row.quantities as UsageEvent["quantities"],
    occurredAt: String(row.occurred_at),
    worldTime: nullable(row.world_time),
  };
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
