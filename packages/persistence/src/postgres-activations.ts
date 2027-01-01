import type {
  ActivationAddress,
  ActivationConfiguration,
  ActivationInspection,
  ActivationPolicy,
  ActivationWake,
  ActorActivation,
  RuntimeAuthorizationContext,
  TurnFiber,
} from "@clockgrove/application";
import {
  CAPABILITY_REGISTRY,
  ConversationRefusedError,
  decodeStoredPartitionHeader,
  type EncodedPartitionState,
  encodeCanonicalNode,
  MAX_ACTOR_ACTIVATIONS,
  MAX_REVOKED_CAPABILITIES,
} from "@clockgrove/application";
import { MAX_ID_OCTETS } from "@clockgrove/contracts";
import {
  CONVERSATION_MESSAGE_LIMIT,
  fenceSessionLife,
  openWakeSession,
} from "./postgres-conversations.js";
import { PostgreSqlGovernedDelivery } from "./postgres-deliveries.js";
import {
  authorizedRead,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";
import { holdConversationInPlay, holdLine } from "./postgres-undo.js";

type Row = Record<string, unknown>;
/** Journal events one activation check reads. */
const ACTIVATION_EVENT_PAGE = 64;

/** An activation check's journal page from its setting: undefined is the default, else 1 to 64. */
export function activationEventPage(setting: string | undefined): number {
  if (setting === undefined) return ACTIVATION_EVENT_PAGE;
  const page = Number(setting);
  if (!Number.isInteger(page) || page < 1 || page > ACTIVATION_EVENT_PAGE)
    throw new Error("ACTIVATION_EVENT_PAGE must be an integer from 1 to 64");
  return page;
}

/** One activation check's journal read. */
export interface ActivationEventPage {
  readonly events: readonly {
    eventId: string;
    eventType: string;
    causalRoot: string;
    /** The event's subject (`payload.objectId`) is this actor, journaled in its policy's space. */
    own: boolean;
    /** The event's `payload.need` (a `needs.threshold-crossed` event's need), else null. */
    need: string | null;
  }[];
  /** More events may be waiting: the page is full, or a visible event's transaction is unsettled. */
  readonly more: boolean;
}
/** One activation check's read of the actor's perceptions (issue 484). */
export interface ActivationPerceptionPage {
  readonly perceptions: readonly {
    /** The perception's place in the actor's cognitive journal, the cursor it moves to. */
    sequence: string;
    perceptionId: string;
    /** The perceived event's type. */
    eventType: string;
    /** `full`, `reduced`, or `none` for an event the actor missed. */
    detailLevel: string;
  }[];
  /** The page is full: more may be waiting. */
  readonly more: boolean;
}
const KEY = "tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4";
const values = (a: ActivationAddress) => [
  a.scope.tenantId,
  a.scope.worldId,
  a.scope.timelineId,
  a.actorId,
];
const activation = (r: Row): ActorActivation => ({
  activationId: String(r.activation_id),
  causalRoot: String(r.causal_root),
  configurationId: String(r.configuration_id),
  reason: r.reason as ActorActivation["reason"],
  evidence: String(r.evidence),
  sessionId: String(r.session_id),
  messageId: String(r.message_id),
  input: String(r.input),
  status: r.status as ActorActivation["status"],
  outcome: String(r.outcome),
  principalId: String(r.principal_id),
  ...(r.delivery_intent == null
    ? {}
    : { delivery: r.delivery_intent as NonNullable<ActorActivation["delivery"]> }),
});

/** Canonical bounded actor activation receipts; the policy row serializes causal admission. */
export class PostgreSqlActivations {
  constructor(
    private readonly client: PostgreSqlClient,
    /** The session message limit wake sessions rotate at: the conversation store's own. */
    private readonly messageLimit: number = CONVERSATION_MESSAGE_LIMIT,
    private readonly now: () => number = () => Date.now(),
    /** Journal events one check reads; a smaller page only makes `events` read less. */
    private readonly eventPage: number = ACTIVATION_EVENT_PAGE,
  ) {}

  /**
   * Writes one configuration and the actor's policy. Without a configuration (issue 323) only the
   * policy changes: an operator revokes a capability without adding a configuration.
   */
  configure(
    a: ActivationAddress,
    config: ActivationConfiguration | undefined,
    policy: ActivationPolicy,
  ): Promise<ActivationInspection> {
    return this.transaction(a, async () => {
      validatePolicy(policy);
      if (config !== undefined) {
        validateConfiguration(config);
        await fenceSessionLife(this.client, a.scope.tenantId, config.sessionId);
        const session = await this.client.query(
          `SELECT state FROM clockgrove.conversation_sessions
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND session_id=$5 AND actor_id=$4 AND space_id=$6`,
          [...values(a), config.sessionId, a.scope.spaceId],
        );
        if ((session.rows[0] as Row | undefined)?.state === "locked")
          throw new ConversationRefusedError("conversation_not_active");
        if ((session.rows[0] as Row | undefined)?.state !== "active")
          throw new Error("activation conversation not found");
      } else await holdLine(this.client, a.scope);
      // The partition fence can already have assigned this transaction an ID. A later snapshot's
      // xmax can exceed it, violating cursor_not_ahead even on INSERT ... ON CONFLICT.
      // Start at configuration's own transaction, skipping all earlier appends.
      await this.client.query(
        `INSERT INTO clockgrove.actor_activation_policies
        (tenant_id,world_id,timeline_id,actor_id,principal_id,space_id,event_cursor_transaction)
        VALUES ($1,$2,$3,$4,$5,$6,pg_current_xact_id())
        ON CONFLICT DO NOTHING`,
        [...values(a), a.participant.principalId, a.scope.spaceId],
      );
      // A period that has passed is closed first, on its own length: its counts must not be
      // charged to the window a new `budgetPeriodMs` starts below.
      const row = await this.roll(a);
      if (row.space_id !== a.scope.spaceId) throw new Error("activation policy not found");
      const configs = row.configurations as ActivationConfiguration[];
      let { allowModel, modelBudget } = policy;
      const expected = policy.exclusive;
      if (
        expected !== undefined &&
        (config?.kind !== "heartbeat" || (expected.remove && config.enabled))
      )
        throw new Error("invalid activation configuration");
      if (config !== undefined) {
        const prior = configs.find((c) => c.id === config.id);
        let next = config;
        if (expected !== undefined) {
          const matches =
            expected.allowModel === row.allow_model &&
            expected.modelBudget === Number(row.model_budget);
          if (config.enabled) {
            // Inspection pages omit older deferred wakes. Check the entire actor under the admission lock.
            if (
              !matches ||
              configs.length !== 0 ||
              (
                await this.client.query(
                  `SELECT 1 FROM clockgrove.actor_activations WHERE ${KEY} AND status IN ('pending','deferred') LIMIT 1`,
                  values(a),
                )
              ).rows.length
            )
              throw new Error("activation policy conflict");
          } else {
            if (
              !prior?.enabled ||
              prior.kind !== "heartbeat" ||
              prior.sessionId !== config.sessionId ||
              (expected.remove &&
                (prior.origin !== undefined ||
                  JSON.stringify(encodeCanonicalNode(prior)) !==
                    JSON.stringify(encodeCanonicalNode({ ...config, enabled: true }))))
            )
              throw new Error("activation policy conflict");
            next = { ...prior, enabled: false };
            if (!matches) {
              allowModel = row.allow_model === true;
              modelBudget = Number(row.model_budget);
            }
          }
        }
        configs.splice(0, configs.length, ...configs.filter((c) => c.id !== config.id));
        // An operator sees and may disable an actor's own configuration; it stays the actor's.
        if (!expected?.remove)
          configs.push(prior?.origin === undefined ? next : { ...next, origin: prior.origin });
        if (configs.length > 64) throw new Error("activation configuration limit reached");
      }
      await this.client.query(
        `UPDATE clockgrove.actor_activation_policies SET configurations=$5::jsonb,
        allow_model=$6,model_budget=$7,revoked_capabilities=coalesce($8::text[],revoked_capabilities),
        wake_limit=coalesce($9::integer,wake_limit),budget_period_ms=coalesce($10::bigint,budget_period_ms),
        period_index=CASE WHEN $10::bigint IS DISTINCT FROM NULL AND $10::bigint<>budget_period_ms
          THEN floor($11::bigint / $10::bigint) ELSE period_index END
        WHERE ${KEY}`,
        [
          ...values(a),
          JSON.stringify(configs),
          allowModel,
          modelBudget,
          policy.revokedCapabilities === undefined ? null : [...policy.revokedCapabilities],
          policy.wakeLimit ?? null,
          policy.budgetPeriodMs ?? null,
          // A new period length restarts counting at its current window, keeping this window's use.
          this.now(),
        ],
      );
      return this.inspectHere(a);
    });
  }

  /**
   * Writes one of the actor's own configurations (issue 322) under the turn's participant: the
   * policy's budget and model permission are the operator's and stay unchanged. A new one beyond
   * `MAX_ACTOR_ACTIVATIONS` standing actor configurations answers `limit`; a participant who does
   * not own the actor's policy answers `not_owned`.
   */
  actorConfigure(
    a: ActivationAddress,
    config: ActivationConfiguration & { readonly origin: "actor" },
  ): Promise<"configured" | "limit" | "not_owned"> {
    return this.transaction(a, async () => {
      validateConfiguration(config);
      await fenceSessionLife(this.client, a.scope.tenantId, config.sessionId);
      const session = await this.client.query(
        `SELECT state FROM clockgrove.conversation_sessions
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND session_id=$5 AND actor_id=$4 AND space_id=$6`,
        [...values(a), config.sessionId, a.scope.spaceId],
      );
      if ((session.rows[0] as Row | undefined)?.state === "locked")
        throw new ConversationRefusedError("conversation_not_active");
      if ((session.rows[0] as Row | undefined)?.state !== "active")
        throw new Error("activation conversation not found");
      await this.client.query(
        `INSERT INTO clockgrove.actor_activation_policies
        (tenant_id,world_id,timeline_id,actor_id,principal_id,space_id,event_cursor_transaction)
        VALUES ($1,$2,$3,$4,$5,$6,pg_current_xact_id())
        ON CONFLICT DO NOTHING`,
        [...values(a), a.participant.principalId, a.scope.spaceId],
      );
      // Another member's policy for this actor stays invisible here: it is not this one's to change.
      const visible = await this.client.query(
        `SELECT 1 FROM clockgrove.actor_activation_policies WHERE ${KEY}`,
        values(a),
      );
      if (visible.rows.length === 0) return "not_owned";
      const row = await this.policy(a);
      if (row.space_id !== a.scope.spaceId) return "not_owned";
      const configs = (row.configurations as ActivationConfiguration[]).filter(
        (c) => c.id !== config.id,
      );
      const replacing = configs.length !== (row.configurations as unknown[]).length;
      if (!replacing && configs.filter((c) => c.origin === "actor").length >= MAX_ACTOR_ACTIVATIONS)
        return "limit";
      configs.push(config);
      if (configs.length > 64) return "limit";
      await this.client.query(
        `UPDATE clockgrove.actor_activation_policies SET configurations=$5::jsonb WHERE ${KEY}`,
        [...values(a), JSON.stringify(configs)],
      );
      return "configured";
    });
  }

  /**
   * Removes one of the actor's own configurations of `kind`. `absent` when the policy holds no
   * configuration `id` at all, `not_found` when it holds one that is not the actor's own of `kind`,
   * and `not_owned` when another member owns the actor's policy. Refused when an undo has closed
   * `sessionId`, the conversation that asks: what the actor had planned before the undo stays.
   */
  actorRemove(
    a: ActivationAddress,
    id: string,
    kind: "subscription" | "scheduled_intention",
    sessionId: string,
  ): Promise<"removed" | "absent" | "not_found" | "not_owned"> {
    return this.transaction(a, async () => {
      await holdConversationInPlay(this.client, { ...a.scope, sessionId });
      const policy = await this.capabilityPolicy(a);
      if (policy === undefined) return "absent";
      if (!policy.owned) return "not_owned";
      await this.fenceActor(a);
      const row = await this.policy(a);
      const stored = row.configurations as ActivationConfiguration[];
      if (stored.some((c) => c.id === id && "deathDisposition" in c)) return "not_found";
      const life = await this.client.query(
        "SELECT clockgrove.runtime_actor_memory_reader($1,$2,$3,$4) AS living",
        values(a),
      );
      if ((life.rows[0] as Row).living !== true) return "not_found";
      if (!stored.some((c) => c.id === id)) return "absent";
      const configs = stored.filter(
        (c) => !(c.id === id && c.kind === kind && c.origin === "actor"),
      );
      if (configs.length === stored.length) return "not_found";
      await this.client.query(
        `UPDATE clockgrove.actor_activation_policies SET configurations=$5::jsonb WHERE ${KEY}`,
        [...values(a), JSON.stringify(configs)],
      );
      return "removed";
    });
  }

  /**
   * The capabilities revoked for this actor, for every live member of its policy's space, whoever
   * owns the policy (migration 0067); none without a policy.
   */
  revokedCapabilities(a: ActivationAddress): Promise<readonly string[]> {
    return this.transaction(a, async () => (await this.capabilityPolicy(a))?.revoked ?? []);
  }

  /**
   * The actor's policy as any live member sees it: whether the caller owns it, and its revocations;
   * undefined without a policy.
   */
  capabilityPolicyOf(
    a: ActivationAddress,
  ): Promise<{ readonly owned: boolean; readonly revoked: readonly string[] } | undefined> {
    return this.transaction(a, () => this.capabilityPolicy(a));
  }

  private async capabilityPolicy(
    a: ActivationAddress,
  ): Promise<{ readonly owned: boolean; readonly revoked: readonly string[] } | undefined> {
    const result = await this.client.query(
      "SELECT owned, revoked_capabilities FROM clockgrove.actor_capability_policy($1,$2,$3,$4)",
      values(a),
    );
    const row = result.rows[0] as Row | undefined;
    return row === undefined
      ? undefined
      : { owned: row.owned === true, revoked: (row.revoked_capabilities as string[]).map(String) };
  }

  inspect(a: ActivationAddress): Promise<ActivationInspection> {
    return this.policyWrite(a, () => this.inspectHere(a));
  }

  /** The actor's configurations alone, the policy row's one column (empty with no policy). */
  configurations(a: ActivationAddress): Promise<readonly ActivationConfiguration[]> {
    return this.transaction(a, async () => {
      const result = await this.client.query(
        `SELECT configurations FROM clockgrove.actor_activation_policies WHERE ${KEY}`,
        values(a),
      );
      const row = result.rows[0] as Row | undefined;
      return (row?.configurations ?? []) as ActivationConfiguration[];
    });
  }

  admit(a: ActivationAddress, wake: ActivationWake): Promise<ActorActivation> {
    return this.transaction(a, async () => {
      if (
        !wake.causalRoot ||
        new TextEncoder().encode(wake.causalRoot).length > MAX_ID_OCTETS ||
        typeof wake.evidence !== "string" ||
        new TextEncoder().encode(wake.evidence).length > 8192
      )
        throw new Error("invalid activation evidence");
      const receipt = await this.client.query(
        `SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND causal_root=$5
          AND status IN ('completed','noop')`,
        [...values(a), wake.causalRoot],
      );
      if (receipt.rows[0] !== undefined) return activation(receipt.rows[0] as Row);
      await this.fenceActor(a);
      const eligibility = await this.client.query(
        `SELECT clockgrove.runtime_actor_memory_reader($1,$2,$3,$4) AS living,
                clockgrove.runtime_actor_participant($1,$2,$3,$4) AS participant`,
        values(a),
      );
      const { living, participant } = eligibility.rows[0] as Row;
      if ((!living && participant) || (await this.canonicalActorDead(a)))
        throw new ConversationRefusedError("conversation_not_active");
      const row = await this.roll(a);
      const previous = await this.client.query(
        `SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND causal_root=$5`,
        [...values(a), wake.causalRoot],
      );
      const prior = previous.rows[0] ? activation(previous.rows[0] as Row) : undefined;
      if (prior && prior.status !== "deferred") {
        if (!living && prior.status === "pending")
          throw new ConversationRefusedError("conversation_not_active");
        return prior;
      }
      if (!prior && Number(row.period_wakes) >= Number(row.wake_limit))
        throw new Error("activation wake limit reached");
      const configs = row.configurations as ActivationConfiguration[];
      const config = configs.find((c) => c.id === wake.configurationId);
      if (!config) throw new Error("activation configuration not found");
      if (
        (wake.reason.kind !== config.kind && wake.reason.kind !== "perception") ||
        (config.promiseId !== undefined && wake.reason.kind !== "scheduled_intention")
      )
        throw new Error("activation reason mismatch");
      if (!prior && config.delivery !== undefined && wake.reason.kind === "subscription") {
        const { eventId, subscriptionId } = wake.reason;
        if (
          subscriptionId !== config.id ||
          eventId.trim() !== eventId ||
          eventId.length === 0 ||
          eventId.includes("\0") ||
          new TextEncoder().encode(eventId).length > MAX_ID_OCTETS
        )
          throw new Error("activation reason mismatch");
        const event = await this.client.query(
          `SELECT 1 FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
             AND timeline_id=$3 AND event_id=$4 AND event_type=$5`,
          [a.scope.tenantId, a.scope.worldId, a.scope.timelineId, eventId, config.eventType],
        );
        if (event.rows.length !== 1) throw new Error("activation reason mismatch");
      }
      const configured = await this.client.query(
        `SELECT state FROM clockgrove.conversation_sessions
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND session_id=$5
         FOR UPDATE`,
        [...values(a), config.sessionId],
      );
      const state = (configured.rows[0] as Row | undefined)?.state;
      // Deleting the last session also ends participant memory access. A stale wake can
      // only retire its configuration, never start a turn or overwrite a death disposition.
      if (
        "deathDisposition" in config ||
        (state !== "deleted" && (!living || (state !== "active" && state !== "archived")))
      )
        throw new ConversationRefusedError("conversation_not_active");
      const pending = await this.client.query(
        `SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND status='pending' ORDER BY activation_id LIMIT 1`,
        values(a),
      );
      const promiseId = prior
        ? prior.reason.kind === "scheduled_intention"
          ? prior.reason.promiseId
          : undefined
        : config.promiseId;
      let promisePending = true;
      if (promiseId !== undefined) {
        const projected = await this.client.query(
          `SELECT revision,simulation_time,document_version,document,document_hash
           FROM clockgrove.partition_states WHERE tenant_id=$1 AND world_id=$2
             AND timeline_id=$3 AND space_id=$4`,
          [a.scope.tenantId, a.scope.worldId, a.scope.timelineId, a.scope.spaceId],
        );
        const stored = projected.rows[0] as Row | undefined;
        if (!stored) promisePending = false;
        else {
          const world = decodeStoredPartitionHeader({
            revision: BigInt(String(stored.revision)),
            simulationTime: BigInt(String(stored.simulation_time)),
            documentVersion: Number(stored.document_version),
            document: stored.document as EncodedPartitionState["document"],
            documentHash: String(stored.document_hash),
          });
          promisePending = (world.promises ?? []).some(
            (p) =>
              p.promiseId === promiseId &&
              p.promisorId === a.actorId &&
              world.simulationTime < p.deadline,
          );
        }
      }
      let status: ActorActivation["status"] = "pending";
      let outcome = "admitted";
      if (!promisePending) {
        status = "noop";
        outcome = "promise_not_pending";
      } else if (state === "deleted") {
        status = "noop";
        outcome = config.compiledRoutine === "noop" ? "compiled_noop" : "conversation_not_active";
      } else if (!config.enabled || (!row.allow_model && config.compiledRoutine !== "policy")) {
        status = "deferred";
        outcome = "policy_denied";
      } else if (config.compiledRoutine === "noop") {
        status = "noop";
        outcome = "compiled_noop";
      } else if (
        config.compiledRoutine !== "policy" &&
        Number(row.model_calls_reserved) >= Number(row.model_budget) &&
        !pending.rows[0]
      ) {
        status = "deferred";
        outcome = "budget_exhausted";
      }
      const joined =
        status === "pending" && pending.rows[0] ? activation(pending.rows[0] as Row) : undefined;
      if (prior && joined) return prior;
      const id = prior?.activationId ?? joined?.activationId ?? crypto.randomUUID();
      const hasFiber = async (session: string, message: string) =>
        (
          await this.client.query(
            `SELECT 1 FROM clockgrove.conversation_turn_fibers
              WHERE tenant_id=$1 AND session_id=$2 AND message_id=$3`,
            [a.scope.tenantId, session, message],
          )
        ).rows.length > 0;
      // Issue 366: a model wake runs in a wake session of the configured session, so wakes never fill
      // the person's conversation; a wake session is reused until it nears the limit. Nothing is deleted.
      const wakeSession = async (): Promise<string> => {
        // A configured session the person archived or deleted refuses the turn, as it always has.
        const configured = await this.client.query(
          `SELECT 1 FROM clockgrove.conversation_sessions
            WHERE tenant_id=$1 AND session_id=$2 AND state='active'`,
          [a.scope.tenantId, config.sessionId],
        );
        if (configured.rows.length !== 1) return config.sessionId;
        const latest = (
          await this.client.query(
            `SELECT session_id, wake_generation, message_count, state,
                    (SELECT count(*) FROM clockgrove.conversation_turn_fibers f
                      WHERE f.tenant_id=s.tenant_id AND f.session_id=s.session_id) AS fibers
               FROM clockgrove.conversation_sessions s
              WHERE tenant_id=$1 AND wake_of=$2 ORDER BY wake_generation DESC LIMIT 1`,
            [a.scope.tenantId, config.sessionId],
          )
        ).rows[0] as Row | undefined;
        if (
          latest !== undefined &&
          latest.state === "active" &&
          Number(latest.message_count) + 2 <= this.messageLimit &&
          Number(latest.fibers) < this.messageLimit / 2
        )
          return String(latest.session_id);
        return openWakeSession(
          this.client,
          a.participant,
          { tenantId: a.scope.tenantId, sessionId: config.sessionId },
          Number(latest?.wake_generation ?? 0) + 1,
        );
      };
      const sessionId =
        joined?.sessionId ??
        (prior
          ? status === "pending" && !(await hasFiber(prior.sessionId, prior.messageId))
            ? await wakeSession()
            : prior.sessionId
          : status === "pending"
            ? await wakeSession()
            : config.sessionId);
      const messageId = prior?.messageId ?? joined?.messageId ?? `activation:${id}`;
      const input = prior?.input ?? joined?.input ?? config.input;
      if (status === "pending" && config.compiledRoutine !== "policy" && !joined && !prior)
        await this.client.query(
          `UPDATE clockgrove.actor_activation_policies SET model_calls_reserved=model_calls_reserved+1 WHERE ${KEY}`,
          values(a),
        );
      if (status === "noop" && (!prior || promiseId === config.promiseId)) {
        const updated = configs.map((c) =>
          c.id === config.id ? { ...c, enabled: false, nextWakeAt: null } : c,
        );
        await this.client.query(
          `UPDATE clockgrove.actor_activation_policies SET configurations=$5::jsonb WHERE ${KEY}`,
          [...values(a), JSON.stringify(updated)],
        );
      }
      if (prior) {
        await this.client.query(
          `UPDATE clockgrove.actor_activations SET status=$6,outcome=$7,session_id=$8
          WHERE ${KEY} AND causal_root=$5`,
          [...values(a), wake.causalRoot, status, outcome, sessionId],
        );
        return { ...prior, status, outcome, sessionId };
      }
      const result = await this.client.query(
        `INSERT INTO clockgrove.actor_activations
        (tenant_id,world_id,timeline_id,actor_id,causal_root,activation_id,principal_id,configuration_id,
         reason,evidence,session_id,message_id,input,status,outcome,space_id,leader,has_reservation,delivery_intent)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb) RETURNING *`,
        [
          ...values(a),
          wake.causalRoot,
          id,
          a.participant.principalId,
          config.id,
          JSON.stringify(
            wake.reason.kind === "scheduled_intention" && config.promiseId !== undefined
              ? { ...wake.reason, promiseId: config.promiseId }
              : wake.reason,
          ),
          wake.evidence,
          sessionId,
          messageId,
          input,
          status,
          outcome,
          a.scope.spaceId,
          joined === undefined,
          status === "pending" && config.compiledRoutine !== "policy",
          (joined ? joined.delivery : config.delivery) === undefined
            ? null
            : JSON.stringify(joined ? joined.delivery : config.delivery),
        ],
      );
      return activation(result.rows[0] as Row);
    });
  }

  deliver(a: ActivationAddress, activationId: string) {
    return new PostgreSqlGovernedDelivery(
      this.client,
      () => new Date(this.now()),
    ).requestActivation(a, activationId);
  }

  /** Reserves a sampled policy shadow call without deferring the deterministic activation. */
  reservePolicyShadowModel(a: ActivationAddress, fiber: TurnFiber): Promise<boolean> {
    return this.policyWrite(a, async () => {
      await this.rollPeriod(a);
      const result = await this.client.query(
        `UPDATE clockgrove.actor_activation_policies p
         SET model_calls_reserved=p.model_calls_reserved+1
         WHERE ${KEY} AND p.principal_id=$5 AND p.allow_model
           AND p.model_calls_reserved < p.model_budget
           AND EXISTS (
             SELECT 1 FROM clockgrove.actor_activations r
             JOIN clockgrove.conversation_turn_fibers f
               ON f.tenant_id=r.tenant_id AND f.session_id=r.session_id AND f.message_id=r.message_id
             WHERE r.tenant_id=p.tenant_id AND r.world_id=p.world_id
               AND r.timeline_id=p.timeline_id AND r.actor_id=p.actor_id
               AND r.principal_id=$5 AND r.session_id=$6 AND r.message_id=$7
               AND r.status='pending' AND f.lease_epoch=$8 AND f.phase='model_running'
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.configurations) c
                 WHERE c->>'id'=r.configuration_id AND c->>'enabled'='true'
                   AND c->>'compiledRoutine'='policy'))
         RETURNING p.actor_id`,
        [
          ...values(a),
          a.participant.principalId,
          fiber.sessionId,
          fiber.messageId,
          fiber.leaseEpoch,
        ],
      );
      return result.rows.length === 1;
    });
  }

  beforeModel(a: ActivationAddress, fiber: TurnFiber): Promise<string | undefined> {
    return this.policyWrite(a, async () => {
      // A turn with no activation policy (plain talk) has no period to roll.
      await this.rollPeriod(a);
      const result = await this.client.query(
        `SELECT clockgrove.activation_model_gate($1,$2,$3,$4,$5,$6,$7,$8) AS status`,
        [
          ...values(a),
          a.participant.principalId,
          fiber.sessionId,
          fiber.messageId,
          fiber.leaseEpoch,
        ],
      );
      const status = (result.rows[0] as Row).status;
      return status === null ? undefined : String(status);
    });
  }

  settle(a: ActivationAddress, id: string, outcome: string): Promise<void> {
    return this.policyWrite(a, async () => {
      await this.policy(a);
      const settled = await this.client.query(
        `UPDATE clockgrove.actor_activations SET status='completed',outcome=$6
        WHERE ${KEY} AND activation_id=$5 AND status='pending' RETURNING configuration_id`,
        [...values(a), id, outcome],
      );
      if (settled.rows.length === 0) return;
      const row = await this.policy(a);
      const records = await this.client.query(
        `SELECT configuration_id FROM clockgrove.actor_activations
        WHERE ${KEY} AND activation_id=$5`,
        [...values(a), id],
      );
      const ids = new Set((records.rows as Row[]).map((r) => String(r.configuration_id)));
      // An actor's own one-shot intention retires once it has fired (issue 322): its receipt stays
      // and a replayed wake answers from it, but it no longer holds a standing place.
      const retired = (c: ActivationConfiguration) =>
        ids.has(c.id) &&
        c.origin === "actor" &&
        c.kind === "scheduled_intention" &&
        c.intervalMs === null &&
        c.nextWakeAt !== null;
      const configs = (row.configurations as ActivationConfiguration[])
        .filter((c) => !retired(c))
        .map((c) =>
          ids.has(c.id) && c.nextWakeAt !== null
            ? {
                ...c,
                nextWakeAt:
                  c.intervalMs === null
                    ? null
                    : c.nextWakeAt +
                      Math.max(1, Math.floor((this.now() - c.nextWakeAt) / c.intervalMs) + 1) *
                        c.intervalMs,
              }
            : c,
        );
      await this.client.query(
        `UPDATE clockgrove.actor_activation_policies SET configurations=$5::jsonb WHERE ${KEY}`,
        [...values(a), JSON.stringify(configs)],
      );
    });
  }

  /**
   * Read each journal event once, in (transaction, position) order after the cursor; configuration
   * matches are evaluated without invoking a model. Partitions commit in parallel, so a lower
   * position can become visible after a higher one (migration 0043). Only events whose appending
   * transaction is older than this snapshot's xmin are read: those transactions have all ended, so
   * the cursor never passes an event that can still appear. A visible later event waits for the
   * next check, and `more` asks for that check promptly.
   */
  events(a: ActivationAddress): Promise<ActivationEventPage> {
    return this.transaction(a, async () => {
      const policy = await this.policy(a);
      const result = await this.client.query(
        `SELECT event_id,event_type,coalesce(causation_id,event_id) AS causal_root,
          coalesce(space_id = $8 AND subject.object_id = $7, false) AS own,
          subject.need,
          transaction_id < settled.horizon AS settled
        FROM clockgrove.events
        CROSS JOIN (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS horizon) settled
        CROSS JOIN LATERAL (
          SELECT coalesce(payload->>'objectId', kernel.object_id) AS object_id,
            coalesce(payload->>'need', kernel.need) AS need
          FROM (
            -- A kernel event is journaled as {kernelEvent: canonical record}: its subject and need
            -- are the objectId and need fields of the record's payload field.
            SELECT max(field->1->>1) FILTER (WHERE field->>0 = 'objectId') AS object_id,
              max(field->1->>1) FILTER (WHERE field->>0 = 'need') AS need
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload #> '{kernelEvent,1}') = 'array'
                THEN payload #> '{kernelEvent,1}' ELSE '[]'::jsonb END) AS part,
              jsonb_array_elements(CASE WHEN part->>0 = 'payload'
                AND jsonb_typeof(part #> '{1,1}') = 'array' THEN part #> '{1,1}' ELSE '[]'::jsonb END)
                AS field
          ) kernel
        ) subject
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
          AND (transaction_id,journal_position) > ($4::xid8,$5::bigint)
        ORDER BY transaction_id,journal_position LIMIT $6`,
        [
          a.scope.tenantId,
          a.scope.worldId,
          a.scope.timelineId,
          policy.event_cursor_transaction,
          policy.event_cursor,
          this.eventPage + 1,
          a.actorId,
          policy.space_id,
        ],
      );
      // Settled rows sort before every unsettled one: their transactions are older.
      const rows = result.rows as Row[];
      const settled = rows.filter((r) => r.settled === true).slice(0, this.eventPage);
      return {
        events: settled.map((r) => ({
          eventId: String(r.event_id),
          eventType: String(r.event_type),
          causalRoot: String(r.causal_root),
          own: r.own === true,
          need: typeof r.need === "string" ? r.need : null,
        })),
        more: rows.length > settled.length,
      };
    });
  }

  /**
   * One page of the actor's perceptions after its policy's perception cursor, in the order its
   * cognitive journal recorded them (migration 0092): only what a configuration matches on. The
   * actor's sequence is assigned under a unique key, so a later perception never becomes visible
   * before an earlier one and the cursor never passes one that can still appear.
   */
  perceptions(a: ActivationAddress): Promise<ActivationPerceptionPage> {
    return this.transaction(a, async () => {
      const policy = await this.policy(a);
      const result = await this.client.query(
        `SELECT actor_sequence::text, perception_id, event_type, detail_level
          FROM clockgrove.activation_perceptions($1,$2,$3,$4,$5::bigint,$6)`,
        [...values(a), policy.perception_cursor, ACTIVATION_EVENT_PAGE + 1],
      );
      const rows = result.rows as Row[];
      return {
        perceptions: rows.slice(0, ACTIVATION_EVENT_PAGE).map((r) => ({
          sequence: String(r.actor_sequence),
          perceptionId: String(r.perception_id),
          eventType: String(r.event_type),
          detailLevel: String(r.detail_level),
        })),
        more: rows.length > ACTIVATION_EVENT_PAGE,
      };
    });
  }

  /** Moves the perception cursor to `sequence`, never back. */
  acknowledgePerception(a: ActivationAddress, sequence: string): Promise<void> {
    return this.policyWrite(a, async () => {
      await this.policy(a);
      await this.client.query(
        `UPDATE clockgrove.actor_activation_policies SET perception_cursor=$5::bigint
          WHERE ${KEY} AND perception_cursor < $5::bigint`,
        [...values(a), sequence],
      );
    });
  }

  /** Moves the cursor to `eventId`, never back. */
  acknowledgeEvent(a: ActivationAddress, eventId: string): Promise<void> {
    return this.policyWrite(a, async () => {
      await this.policy(a);
      await this.client.query(
        `UPDATE clockgrove.actor_activation_policies AS p
        SET event_cursor_transaction=e.transaction_id,event_cursor=e.journal_position
        FROM clockgrove.events AS e
        WHERE p.tenant_id=$1 AND p.world_id=$2 AND p.timeline_id=$3 AND p.actor_id=$4
          AND e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3 AND e.event_id=$5
          AND (e.transaction_id,e.journal_position) > (p.event_cursor_transaction,p.event_cursor)`,
        [...values(a), eventId],
      );
    });
  }

  /** Lock physical state before policy, even if the configured session was deleted. Heads
   * before states, as begin_command: a wake's session and artifact inserts key-share the heads. */
  private async fenceActor(a: ActivationAddress): Promise<void> {
    await this.client.query(
      `SELECT 1 FROM clockgrove.lock_partition_states($1,$2,$3,ARRAY(
         SELECT partition_id FROM clockgrove.partition_states
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
         UNION SELECT clockgrove.partitions_holding($1,$2,$3,$5)))`,
      [a.scope.tenantId, a.scope.worldId, a.scope.timelineId, a.scope.spaceId, a.actorId],
    );
  }

  private async canonicalActorDead(a: ActivationAddress): Promise<boolean> {
    const found = await this.client.query(
      // The authorized policy owner can outlive its last session and the actor's physical entry.
      // The definer reads canonical death independently of the participant's scene ceiling.
      "SELECT actor_dead AS dead FROM clockgrove.actor_capability_policy($1,$2,$3,$4)",
      values(a),
    );
    return (found.rows[0] as Row | undefined)?.dead === true;
  }

  private async policy(a: ActivationAddress): Promise<Row> {
    const result = await this.client.query(
      `SELECT * FROM clockgrove.actor_activation_policies WHERE ${KEY} FOR UPDATE`,
      values(a),
    );
    if (!result.rows[0]) throw new Error("activation policy not found");
    return result.rows[0] as Row;
  }
  /** Starts the current wall-clock period when the stored one has passed; answers the locked row. */
  private async roll(a: ActivationAddress): Promise<Row> {
    return (await this.rollPeriod(a)) ?? this.policy(a);
  }
  /** Starts the current wall-clock period when the stored one has passed; answers the row it rolled. */
  private async rollPeriod(a: ActivationAddress): Promise<Row | undefined> {
    const result = await this.client.query(
      `UPDATE clockgrove.actor_activation_policies SET period_index=floor($5::bigint / budget_period_ms),
        period_wakes=0, model_calls_reserved=0
      WHERE ${KEY} AND period_index < floor($5::bigint / budget_period_ms) RETURNING *`,
      [...values(a), this.now()],
    );
    return result.rows[0] as Row | undefined;
  }
  private async inspectHere(a: ActivationAddress): Promise<ActivationInspection> {
    await this.rollPeriod(a);
    const result = await this.client.query(
      `SELECT * FROM clockgrove.actor_activation_policies WHERE ${KEY}`,
      values(a),
    );
    const row = result.rows[0] as Row | undefined;
    const configs = (row?.configurations ?? []) as ActivationConfiguration[];
    // Each bucket is one index-ordered read with a LIMIT (migration 0072's partial indexes), so an
    // inspection does not read the actor's whole receipt history: every pending wake (at most one
    // turn joins them), every deferred scheduled wake (at most one per configuration's next wake,
    // which the planner must see to hold that wake back), the oldest budget-exhausted event
    // deferrals (the ones a period renews), the oldest other deferrals and the newest settled.
    // Decision (runbook, Proactive actor activation): each deferred bucket holds one journal page,
    // the events one scheduled check admits, and the settled bucket four pages of history for the
    // inspector; a later deferral is retried once an older one settles.
    const records = await this.client.query(
      `SELECT * FROM (
        (SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND status='pending')
        UNION ALL
        (SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND status='deferred'
          AND left(causal_root,9)='schedule:')
        UNION ALL
        (SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND status='deferred'
          AND left(causal_root,9)<>'schedule:' AND outcome='budget_exhausted' ORDER BY admitted_at, causal_root LIMIT ${ACTIVATION_EVENT_PAGE})
        UNION ALL
        (SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND status='deferred'
          AND left(causal_root,9)<>'schedule:' AND outcome<>'budget_exhausted' ORDER BY admitted_at, causal_root LIMIT ${ACTIVATION_EVENT_PAGE})
        UNION ALL
        (SELECT * FROM clockgrove.actor_activations WHERE ${KEY} AND status IN ('completed','noop')
          ORDER BY admitted_at DESC, causal_root LIMIT ${4 * ACTIVATION_EVENT_PAGE})
      ) inspected ORDER BY activation_id, causal_root`,
      values(a),
    );
    const times = configs
      .filter((c) => c.enabled && c.nextWakeAt !== null)
      .map((c) => c.nextWakeAt as number);
    const periodMs = Number(row?.budget_period_ms ?? 3600000);
    return {
      configurations: configs,
      activations: (records.rows as Row[]).map(activation),
      policy: {
        allowModel: row?.allow_model === true,
        modelBudget: Number(row?.model_budget ?? 0),
        wakeLimit: Number(row?.wake_limit ?? 120),
        budgetPeriodMs: periodMs,
        revokedCapabilities: ((row?.revoked_capabilities ?? []) as string[]).map(String),
      },
      modelCallsReserved: Number(row?.model_calls_reserved ?? 0),
      period: {
        periodMs,
        wakeLimit: Number(row?.wake_limit ?? 120),
        wakes: Number(row?.period_wakes ?? 0),
        endsAt: row
          ? (Number(row.period_index) + 1) * periodMs
          : (Math.floor(this.now() / periodMs) + 1) * periodMs,
      },
      nextWakeAt: times.length ? Math.min(...times) : null,
    };
  }
  // Writes without a session or partition fence must take the line before any row.
  // Otherwise restoration can wait for the policy while its undo trigger waits for the line.
  private policyWrite<T>(a: ActivationAddress, operation: () => Promise<T>): Promise<T> {
    return this.transaction(a, async () => {
      await holdLine(this.client, a.scope);
      return operation();
    });
  }

  private transaction<T>(a: ActivationAddress, operation: () => Promise<T>): Promise<T> {
    return withClientTransaction(this.client, { authorization: a.participant }, operation);
  }
}

/**
 * The actors of one world timeline whose enabled subscription or threshold names one of
 * `eventTypes`, for the committing world's system principal (`authorization`). Answers each
 * actor's route only: its ID and the space of its policy.
 */
export async function activationEventSubscribers(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly worldId: string; readonly timelineId: string },
  eventTypes: readonly string[],
): Promise<readonly { readonly actorId: string; readonly spaceId: string }[]> {
  const { rows } = await authorizedRead(
    client,
    authorization,
    "SELECT actor_id, space_id FROM clockgrove.activation_event_subscribers(caller.tenant,$1,$2,$3::text[])",
    [scope.worldId, scope.timelineId, eventTypes],
  );
  return (rows as Row[]).map((r) => ({
    actorId: String(r.actor_id),
    spaceId: String(r.space_id),
  }));
}

/**
 * The actors of one world timeline with an enabled perception configuration, for the world's
 * system principal after it records perceptions (migration 0092): each actor's route only.
 */
export function activationPerceptionSubscribers(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly worldId: string; readonly timelineId: string },
): Promise<readonly { readonly actorId: string; readonly spaceId: string }[]> {
  return withClientTransaction(client, { begin: "BEGIN READ ONLY", authorization }, async () => {
    const result = await client.query(
      "SELECT actor_id, space_id FROM clockgrove.activation_perception_subscribers($1,$2,$3)",
      [authorization.tenantId, scope.worldId, scope.timelineId],
    );
    return (result.rows as Row[]).map((r) => ({
      actorId: String(r.actor_id),
      spaceId: String(r.space_id),
    }));
  });
}

function validateConfiguration(c: ActivationConfiguration): void {
  if (c.delivery !== undefined) {
    try {
      CAPABILITY_REGISTRY.get("delivery.request")!.parse(c.delivery);
    } catch {
      throw new Error("invalid activation configuration");
    }
  }
  const kinds = [
    "scheduled_intention",
    "subscription",
    "perception",
    "threshold",
    "heartbeat",
    "tool_completed",
    "operator",
  ];
  if (
    !c.id ||
    c.id.length > 128 ||
    !c.sessionId ||
    !kinds.includes(c.kind) ||
    typeof c.input !== "string" ||
    new TextEncoder().encode(c.input).length > 1024 ||
    (c.compiledRoutine !== "noop" && c.input.trim() === "") ||
    !Number.isSafeInteger(c.priority) ||
    c.priority < 0 ||
    c.priority > 100 ||
    typeof c.enabled !== "boolean" ||
    !["noop", "escalate", "policy"].includes(c.compiledRoutine) ||
    (c.nextWakeAt !== null && (!Number.isSafeInteger(c.nextWakeAt) || c.nextWakeAt < 0)) ||
    (c.intervalMs !== null && (!Number.isSafeInteger(c.intervalMs) || c.intervalMs < 60000)) ||
    (c.eventType !== undefined && (typeof c.eventType !== "string" || c.eventType.length > 256)) ||
    (c.promiseId !== undefined &&
      (c.kind !== "scheduled_intention" ||
        c.delivery === undefined ||
        typeof c.promiseId !== "string" ||
        c.promiseId.length === 0 ||
        new TextEncoder().encode(c.promiseId).length > MAX_ID_OCTETS)) ||
    (c.need !== undefined &&
      (c.kind !== "threshold" || (c.need !== "hunger" && c.need !== "thirst"))) ||
    (c.condition !== undefined &&
      (typeof c.condition !== "string" || new TextEncoder().encode(c.condition).length > 1024))
  )
    throw new Error("invalid activation configuration");
}

function validatePolicy(p: ActivationPolicy): void {
  if (
    typeof p.allowModel !== "boolean" ||
    !Number.isSafeInteger(p.modelBudget) ||
    p.modelBudget < 0 ||
    p.modelBudget > 1000 ||
    (p.wakeLimit !== undefined &&
      (!Number.isSafeInteger(p.wakeLimit) || p.wakeLimit < 1 || p.wakeLimit > 10000)) ||
    (p.budgetPeriodMs !== undefined &&
      (!Number.isSafeInteger(p.budgetPeriodMs) ||
        p.budgetPeriodMs < 60000 ||
        p.budgetPeriodMs > 2592000000)) ||
    (p.revokedCapabilities !== undefined &&
      (p.revokedCapabilities.length > MAX_REVOKED_CAPABILITIES ||
        p.revokedCapabilities.some(
          (name) => typeof name !== "string" || name.length === 0 || name.length > 4096,
        )))
  )
    throw new Error("invalid activation configuration");
}
