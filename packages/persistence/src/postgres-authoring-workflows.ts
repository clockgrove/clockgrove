import {
  type AuthoringPromotionOutcome,
  type AuthoringWorkflowEvent,
  type AuthoringWorkflowSnapshot,
  canonicalBytes,
  decodeAuthoringWorkflowSnapshot,
  decodeCanonicalNode,
  encodeCanonicalNode,
  isAuthoringWorkflowTerminal,
  type RuntimeAuthorizationContext,
  requestedAuthoringWorkflow,
  transitionAuthoringWorkflow,
} from "@clockgrove/application";
import {
  type AuthorityDecision,
  decodeOpaqueId,
  type JsonValue,
  type RunId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import {
  type PostgreSqlClient,
  withAtomicWorldCommands,
  withClientTransaction,
} from "./postgres-transaction.js";

export interface AuthoringWorkflowKey {
  readonly tenantId: TenantId;
  readonly applicationRunId: RunId;
}
export interface AuthoringWorkflowRecord extends AuthoringWorkflowKey {
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly request: unknown;
  readonly snapshot: AuthoringWorkflowSnapshot;
}
export type AuthoringWorkflowEventPayload = Readonly<Record<string, JsonValue>>;
function decodePayload(value: unknown): AuthoringWorkflowEventPayload {
  const visit = (item: unknown): void => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (
      typeof item !== "object" ||
      item === null ||
      Object.getPrototypeOf(item) !== Object.prototype
    )
      throw new Error("authoring payload must contain only JSON values");
    Object.values(item).forEach(visit);
  };
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("authoring payload must be a JSON object");
  visit(value);
  return JSON.parse(JSON.stringify(value)) as AuthoringWorkflowEventPayload;
}
/** Preserve JSON scalar types and finite fractions within the integer-only canonical encoding. */
function payloadIdentity(value: JsonValue): unknown {
  if (Array.isArray(value)) return value.map(payloadIdentity);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, payloadIdentity(item)]),
    );
  return JSON.stringify(value);
}
function canonical(value: unknown): string {
  return new TextDecoder().decode(canonicalBytes(value));
}
function json(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}
function requestValue(found: Record<string, unknown>): unknown {
  return found.request_encoding === "canonical-node"
    ? decodeCanonicalNode(found.request)
    : found.request;
}
function row(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object")
    throw new Error("Invalid authoring workflow row");
  return value as Record<string, unknown>;
}
/** A connection-local transaction serializes revision fences and exact step retries. */
export class PostgreSqlAuthoringWorkflowStore {
  constructor(private readonly client: PostgreSqlClient) {}
  /** Serialize one bounded runtime step with human event admission. The callback must not
   * wait for a human; external effects need their own connection and stable idempotency keys.
   * Only this scoped store joins the transaction. Throwing rolls back all of its writes. */
  async withWorkflowLock<T>(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    operation: (
      store: PostgreSqlAuthoringWorkflowStore,
      record: AuthoringWorkflowRecord,
    ) => Promise<T>,
  ): Promise<T> {
    return withAtomicWorldCommands(this.client, authorization, async (client) => {
      const scoped = new PostgreSqlAuthoringWorkflowStore(client);
      await scoped.readLocked(key);
      return operation(scoped, await scoped.read(authorization, key));
    });
  }
  async register(
    authorization: RuntimeAuthorizationContext,
    input: Omit<AuthoringWorkflowRecord, "snapshot">,
    now: bigint,
  ): Promise<AuthoringWorkflowSnapshot> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const snapshot = requestedAuthoringWorkflow(input.applicationRunId, now);
      await this.client.query(
        `INSERT INTO clockgrove.authoring_workflows(tenant_id,world_id,timeline_id,run_id,request,snapshot,request_encoding)
     VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,'canonical-node') ON CONFLICT DO NOTHING`,
        [
          input.tenantId,
          input.worldId,
          input.timelineId,
          input.applicationRunId,
          json(encodeCanonicalNode(input.request)),
          json(snapshot),
        ],
      );
      const found = await this.readLocked(input);
      if (
        found.world_id !== input.worldId ||
        found.timeline_id !== input.timelineId ||
        canonical(requestValue(found)) !== canonical(input.request)
      )
        throw new Error("authoring workflow request identity conflict");
      return decodeAuthoringWorkflowSnapshot(found.snapshot);
    });
  }
  private async readLocked(
    key: AuthoringWorkflowKey,
    lock = true,
  ): Promise<Record<string, unknown>> {
    const result = await this.client.query(
      "SELECT * FROM clockgrove.authoring_workflows WHERE tenant_id=$1 AND run_id=$2" +
        (lock ? " FOR UPDATE" : ""),
      [key.tenantId, key.applicationRunId],
    );
    if (result.rows.length !== 1) throw new Error("authoring workflow not found");
    return row(result.rows[0]);
  }
  async read(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
  ): Promise<AuthoringWorkflowRecord> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const found = await this.readLocked(key, false);
      return {
        ...key,
        worldId: found.world_id as WorldId,
        timelineId: found.timeline_id as TimelineId,
        request: requestValue(found),
        snapshot: decodeAuthoringWorkflowSnapshot(found.snapshot),
      };
    });
  }
  async transition(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    stepId: string,
    revision: bigint,
    event: AuthoringWorkflowEvent,
    now: bigint,
  ): Promise<AuthoringWorkflowSnapshot> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const found = await this.readLocked(key);
      const prior = await this.client.query(
        "SELECT event,snapshot FROM clockgrove.authoring_workflow_transitions WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3",
        [key.tenantId, key.applicationRunId, stepId],
      );
      if (prior.rows.length) {
        const retained = row(prior.rows[0]);
        if (canonical(retained.event) !== canonical(JSON.parse(json(event))))
          throw new Error("authoring step identity conflict");
        return decodeAuthoringWorkflowSnapshot(retained.snapshot);
      }
      if (
        event.type === "answers" ||
        event.type === "review" ||
        event.type === "confirmation" ||
        event.type === "cancel"
      ) {
        const queued = await this.client.query(
          "SELECT event FROM clockgrove.authoring_workflow_events WHERE tenant_id=$1 AND run_id=$2 AND authority_decision_id=$3",
          [key.tenantId, key.applicationRunId, event.decisionId],
        );
        if (
          queued.rows.length !== 1 ||
          canonical(row(queued.rows[0]).event) !==
            canonical(
              event.type === "cancel" ? { type: event.type, decisionId: event.decisionId } : event,
            )
        )
          throw new Error("authorized authoring event required");
      }
      const current = decodeAuthoringWorkflowSnapshot(found.snapshot);
      if (current.revision !== revision) throw new Error("authoring revision conflict");
      const result = transitionAuthoringWorkflow(current, event, now);
      if (result.status !== "transitioned") throw new Error(result.code);
      decodeAuthoringWorkflowSnapshot(result.snapshot);
      await this.client.query(
        `UPDATE clockgrove.authoring_workflows SET snapshot=$3::jsonb,branch_timeline_id=$4,terminal=$5
    WHERE tenant_id=$1 AND run_id=$2`,
        [
          key.tenantId,
          key.applicationRunId,
          json(result.snapshot),
          result.snapshot.evidence.branchTimelineId ?? null,
          isAuthoringWorkflowTerminal(result.snapshot.state),
        ],
      );
      await this.client.query(
        `INSERT INTO clockgrove.authoring_workflow_transitions(tenant_id,run_id,revision,step_id,event,snapshot)
    VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)`,
        [
          key.tenantId,
          key.applicationRunId,
          result.snapshot.revision.toString(),
          stepId,
          json(event),
          json(result.snapshot),
        ],
      );
      return result.snapshot;
    });
  }
  /** Compilation is retained by the existing immutable workflow step writer. */
  async compilationReceipt(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
  ): Promise<string | undefined> {
    return withClientTransaction(this.client, { authorization }, async () => {
      await this.readLocked(key);
      const result = await this.client.query(
        `SELECT event->>'compilation' AS compilation FROM clockgrove.authoring_workflow_transitions
         WHERE tenant_id=$1 AND run_id=$2 AND event ? 'compilation' ORDER BY revision LIMIT 1`,
        [key.tenantId, key.applicationRunId],
      );
      const value = result.rows.length ? row(result.rows[0]).compilation : undefined;
      if (value !== undefined && typeof value !== "string")
        throw new Error("invalid compilation receipt");
      return value;
    });
  }
  async pendingEvents(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
  ): Promise<readonly unknown[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      await this.readLocked(key);
      const result = await this.client.query(
        `SELECT e.event FROM clockgrove.authoring_workflow_events e
         WHERE e.tenant_id=$1 AND e.run_id=$2 AND NOT EXISTS(
           SELECT FROM clockgrove.authoring_workflow_transitions t WHERE t.tenant_id=e.tenant_id AND t.run_id=e.run_id
           AND t.event->>'decisionId'=e.authority_decision_id)
         ORDER BY (e.event->>'type'='cancel') DESC,e.event_id LIMIT 1`,
        [key.tenantId, key.applicationRunId],
      );
      return result.rows.map((value) => row(value).event);
    });
  }
  /** Recover the original effect key from the first committed transition of this kind. */
  async stepIdForEvent(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    eventType: AuthoringWorkflowEvent["type"],
  ): Promise<string | undefined> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT step_id FROM clockgrove.authoring_workflow_transitions
         WHERE tenant_id=$1 AND run_id=$2 AND event->>'type'=$3 ORDER BY revision LIMIT 1`,
        [key.tenantId, key.applicationRunId, eventType],
      );
      if (!result.rows.length) return undefined;
      const stepId = row(result.rows[0]).step_id;
      if (typeof stepId !== "string") throw new Error("Invalid authoring workflow step id");
      return stepId;
    });
  }
  /** Reconcile a committed fork without reacquiring the original author's membership. */
  async recoverFork(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    stepId: string,
  ): Promise<Readonly<{ branchTimelineId: TimelineId; manifestHash: string }> | undefined> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.recover_authoring_fork($1,$2,$3) AS fork",
        [key.tenantId, key.applicationRunId, stepId],
      );
      const found = row(result.rows[0]).fork;
      if (found === null) return undefined;
      const fork = row(found);
      if (typeof fork.manifestHash !== "string") throw new Error("Invalid authoring fork hash");
      return {
        branchTimelineId: decodeOpaqueId(fork.branchTimelineId, "TimelineId"),
        manifestHash: fork.manifestHash,
      };
    });
  }
  /** Only an exact promoting workflow step may resolve the canonical promotion receipts. */
  async reconcilePromotion(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    stepId: string,
  ): Promise<AuthoringPromotionOutcome> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.reconcile_authoring_promotion($1,$2,$3) AS outcome",
        [key.tenantId, key.applicationRunId, stepId],
      );
      const outcome = row(row(result.rows[0]).outcome);
      if (outcome.status === "untouched") return { status: "untouched" };
      if (
        outcome.status !== "committed" ||
        !Array.isArray(outcome.receipts) ||
        !outcome.receipts.length
      )
        throw new Error("Invalid authoring promotion outcome");
      return {
        status: "committed",
        receipts: outcome.receipts.map((id) => decodeOpaqueId(id, "CommandId")),
      };
    });
  }
  /** Archive only the canonical fork belonging to this workflow, including an uncertain fork. */
  async archiveBranch(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    branchTimelineId: TimelineId,
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, async () => {
      await this.client.query("SELECT clockgrove.archive_authoring_branch($1,$2,$3)", [
        key.tenantId,
        key.applicationRunId,
        branchTimelineId,
      ]);
    });
  }
  /** Retain consumed payloads as evidence for later native effect recovery. */
  async eventPayload(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    decisionId: AuthorityDecision["authorityDecisionId"],
  ): Promise<AuthoringWorkflowEventPayload | undefined> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT payload FROM clockgrove.authoring_workflow_events WHERE tenant_id=$1 AND run_id=$2 AND authority_decision_id=$3",
        [key.tenantId, key.applicationRunId, decisionId],
      );
      if (!result.rows.length) return undefined;
      const payload = row(result.rows[0]).payload;
      return payload === null ? undefined : decodePayload(payload);
    });
  }
  async submitEvent(
    authorization: RuntimeAuthorizationContext,
    key: AuthoringWorkflowKey,
    eventId: string,
    event: Extract<
      AuthoringWorkflowEvent,
      { type: "answers" | "review" | "confirmation" | "cancel" }
    >,
    decision: AuthorityDecision,
    now: bigint,
    payload?: AuthoringWorkflowEventPayload,
  ): Promise<void> {
    const retainedPayload = payload === undefined ? null : decodePayload(payload);
    await withClientTransaction(this.client, { authorization }, async () => {
      const admission = await this.client.query(
        "SELECT clockgrove.lock_authoring_event($1,$2) AS allowed",
        [key.tenantId, key.applicationRunId],
      );
      if (row(admission.rows[0]).allowed !== true) throw new Error("authoring permission required");
      const current = decodeAuthoringWorkflowSnapshot((await this.readLocked(key, false)).snapshot);
      if (
        decision.authorityDecisionId !== event.decisionId ||
        decision.tenantId !== key.tenantId ||
        decision.outcome !== "allow"
      )
        throw new Error("authoring event decision mismatch");
      const prior = await this.client.query(
        "SELECT event,payload,authority_decision_id,principal_id FROM clockgrove.authoring_workflow_events WHERE tenant_id=$1 AND run_id=$2 AND event_id=$3",
        [key.tenantId, key.applicationRunId, eventId],
      );
      if (prior.rows.length) {
        const retained = row(prior.rows[0]);
        if (
          canonical(retained.event) !== canonical(event) ||
          canonical(
            payloadIdentity(retained.payload === null ? null : decodePayload(retained.payload)),
          ) !== canonical(payloadIdentity(retainedPayload)) ||
          retained.authority_decision_id !== decision.authorityDecisionId ||
          retained.principal_id !== authorization.principalId
        )
          throw new Error("authoring event identity conflict");
        return;
      }
      const expected =
        event.type === "answers"
          ? "clarification_wait"
          : event.type === "review"
            ? "review_wait"
            : "promotion_wait";
      if (
        (event.type === "cancel"
          ? isAuthoringWorkflowTerminal(current.state) || event.promotion !== undefined
          : current.state !== expected ||
            current.waitExpiresAt === undefined ||
            now >= current.waitExpiresAt) ||
        now < current.enteredAt
      )
        throw new Error("authoring wait not active");
      const bytes = canonicalBytes({
        key,
        eventId,
        event,
        payload: payloadIdentity(retainedPayload),
      });
      await this.client.query(
        `INSERT INTO clockgrove.command_receipts(tenant_id,command_id,request_hash,command_bytes,target_address,status,
          provenance,attribution,action_id,correlation_id,expected)
         VALUES($1,$2,'sha256:'||encode(sha256($3::bytea),'hex'),$3,$4::jsonb,'pending','attributed',$5::jsonb,$6,$7,'{}')`,
        [
          key.tenantId,
          decision.commandId,
          bytes,
          json({
            version: 1,
            tenantId: key.tenantId,
            worldId: decision.worldId,
            timelineId: decision.timelineId,
            kind: "world",
            id: decision.worldId,
          }),
          json(decision.attribution),
          decision.actionId,
          eventId,
        ],
      );
      await this.client.query(
        `INSERT INTO clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs,reason_code)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10)`,
        [
          decision.tenantId,
          decision.authorityDecisionId,
          decision.commandId,
          decision.outcome,
          decision.worldId,
          decision.timelineId,
          decision.actionId,
          json(decision.attribution),
          json(decision.inputs),
          decision.reasonCode ?? null,
        ],
      );
      await this.client.query(
        "UPDATE clockgrove.command_receipts SET status='committed',authority_decision_id=$3,committed_at=statement_timestamp(),result=$4::jsonb WHERE tenant_id=$1 AND command_id=$2",
        [key.tenantId, decision.commandId, decision.authorityDecisionId, json({ eventId })],
      );
      await this.client.query(
        `INSERT INTO clockgrove.authoring_workflow_events(tenant_id,run_id,event_id,principal_id,authority_decision_id,event,payload)
    VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)`,
        [
          key.tenantId,
          key.applicationRunId,
          eventId,
          authorization.principalId,
          decision.authorityDecisionId,
          json(event),
          retainedPayload === null ? null : json(retainedPayload),
        ],
      );
    });
  }
}
