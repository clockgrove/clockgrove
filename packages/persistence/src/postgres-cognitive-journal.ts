import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  EpisodeRefusedError,
  JOURNAL_EVENT_REGISTRY,
  verifyCognitiveEvents,
} from "@clockgrove/application";
import type { CognitiveEventDraft, CognitiveEventType } from "@clockgrove/contracts";

import { COGNITIVE_OVERLAY_CTE } from "./postgres-cognitive-overlay.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

type Row = Readonly<Record<string, unknown>>;

export interface CognitiveJournalScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
}

/**
 * The command a batch of cognitive events belongs to and its authority decision. The database admits
 * the append only when that decision allowed the same world and timeline under a ceiling holding
 * `private_cognition`; the writing principal is the caller's own and is stored with each row.
 */
export interface CognitiveAppendCause {
  readonly commandId: string;
  readonly authorityDecisionId: string;
}

/** The most events one `readActor` call returns, as the journal debugger caps a fold. */
export const COGNITIVE_READ_LIMIT = 2_000;

/** A window of an actor's stream: events after `afterSequence` (default 0), at most `limit`. */
export interface CognitiveReadRange {
  readonly afterSequence?: bigint;
  readonly limit: number;
}

export interface AppendedCognitiveEvent {
  readonly eventId: string;
  readonly actorId: string;
  readonly actorSequence: bigint;
}

export interface StoredCognitiveEvent extends AppendedCognitiveEvent {
  readonly type: CognitiveEventType;
  readonly schemaVersion: number;
  readonly simulationTime: bigint;
  readonly privacyClass: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadHash: string;
}

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

export function decodeStoredCognitiveEvent(row: Row): StoredCognitiveEvent {
  const payload = row.payload;
  const schemaVersion = row.schema_version;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new TypeError("PostgreSQL returned a malformed payload");
  }
  if (typeof schemaVersion !== "number") {
    throw new TypeError("PostgreSQL returned a malformed schema_version");
  }
  return {
    eventId: text(row, "event_id"),
    actorId: text(row, "actor_id"),
    actorSequence: BigInt(text(row, "actor_sequence")),
    type: text(row, "event_type") as CognitiveEventType,
    schemaVersion,
    simulationTime: BigInt(text(row, "simulation_time")),
    privacyClass: text(row, "privacy_class"),
    payload: payload as Readonly<Record<string, unknown>>,
    payloadHash: text(row, "payload_hash"),
  };
}

/**
 * A `BeliefRevised`, `ConsolidationRecorded` or `EpisodeAccessibilityChanged` offered to the generic cognitive append, code
 * `belief-route`: a revision is written only by the world's perception pass
 * (`PostgreSqlPerceptionStore`) or a consolidation job (`PostgreSqlConsolidationStore`), with its
 * current-belief row, as the world's system principal (migration 0095).
 */
export class BeliefRouteError extends Error {
  readonly code = "belief-route";
  constructor() {
    super("belief and consolidation events are written only by their specialized stores");
    this.name = "BeliefRouteError";
  }
}

/**
 * A `RelationshipRevised` offered to the generic cognitive append, code `relationship-route`: a
 * revision is written only by the world's perception pass (`PostgreSqlPerceptionStore`), with its
 * current-relationship row, as the world's system principal (issue 542).
 */
export class RelationshipRouteError extends Error {
  readonly code = "relationship-route";
  constructor() {
    super("relationship revisions are written only by the perception pass");
    this.name = "RelationshipRouteError";
  }
}

/**
 * The private cognitive journal over `clockgrove.cognitive_events` (migration 0088): append-only
 * streams per actor, written and read under RLS in the caller's authorized transaction. Only opaque
 * IDs leave this class; payloads are never logged.
 */
export class PostgreSqlCognitiveJournal {
  constructor(private readonly client: PostgreSqlClient) {}

  /**
   * Appends the batch at each actor's next sequence, all or nothing; a refused batch opens no
   * transaction. An `EpisodeRecorded` is refused here (`EpisodeRefusedError`, code `episode-route`):
   * an episode is written only through `PostgreSqlPerceptionStore`, which validates it against the
   * perceptions its actor holds and links a repeated experience to the first. A `BeliefRevised` is
   * refused too (`BeliefRouteError`), as are `ConsolidationRecorded` and `EpisodeAccessibilityChanged`, and so is a `RelationshipRevised` (`RelationshipRouteError`).
   */
  async append(
    authorization: RuntimeAuthorizationContext,
    scope: CognitiveJournalScope,
    cause: CognitiveAppendCause,
    drafts: readonly CognitiveEventDraft[],
  ): Promise<readonly AppendedCognitiveEvent[]> {
    if (drafts.some((draft) => draft.type === "EpisodeRecorded"))
      throw new EpisodeRefusedError("episode-route");
    if (
      drafts.some(
        (draft) =>
          draft.type === "BeliefRevised" ||
          draft.type === "ConsolidationRecorded" ||
          draft.type === "EpisodeAccessibilityChanged",
      )
    )
      throw new BeliefRouteError();
    if (drafts.some((draft) => draft.type === "RelationshipRevised"))
      throw new RelationshipRouteError();
    if (
      drafts.some(
        (draft) => draft.type === "FieldGuideShared" || draft.type === "FieldGuideShareRevoked",
      )
    )
      throw new Error("guide-sharing-route");
    verifyCognitiveEvents(drafts, JOURNAL_EVENT_REGISTRY);
    return withClientTransaction(this.client, { authorization }, async () => {
      const appended: AppendedCognitiveEvent[] = [];
      const locked = new Set<string>();
      for (const draft of drafts) {
        if (!locked.has(draft.actorId)) {
          locked.add(draft.actorId);
          await this.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `cognitive:${scope.tenantId}:${scope.worldId}:${scope.timelineId}:${draft.actorId}`,
          ]);
        }
        const result = await this.client.query(
          `WITH ${COGNITIVE_OVERLAY_CTE}, inserted AS (
           INSERT INTO clockgrove.cognitive_events (
             tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
             schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id,
             command_id, authority_decision_id)
           SELECT $1, $2, $3, $4, coalesce(max(actor_sequence), 0) + 1, $5, $6, $7, $8::bigint, $9,
                  $10::jsonb, $11, $12, $13, $14
             FROM clockgrove.cognitive_events
            WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND actor_id = $4
           RETURNING event_id, actor_id, actor_sequence
           )
           SELECT inserted.event_id, inserted.actor_id,
                  (inserted.actor_sequence + coalesce(head.actor_sequence, 0))::text AS actor_sequence
             FROM inserted LEFT JOIN cognitive_heads head ON head.actor_id = inserted.actor_id`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            draft.actorId,
            draft.eventId,
            draft.type,
            draft.schemaVersion,
            draft.simulationTime.toString(),
            draft.privacyClass,
            JSON.stringify(draft.payload),
            draft.payloadHash,
            authorization.principalId,
            cause.commandId,
            cause.authorityDecisionId,
          ],
        );
        const row = result.rows[0] as Row | undefined;
        if (row === undefined) throw new TypeError("PostgreSQL stored no cognitive event");
        appended.push({
          eventId: text(row, "event_id"),
          actorId: text(row, "actor_id"),
          actorSequence: BigInt(text(row, "actor_sequence")),
        });
      }
      return appended;
    });
  }

  /**
   * The actor's events after `range.afterSequence`, in sequence order, at most `range.limit`
   * (1 to `COGNITIVE_READ_LIMIT`), that the caller's ceiling admits. A caller pages on with the last
   * returned `actorSequence`.
   */
  async readActor(
    authorization: RuntimeAuthorizationContext,
    scope: CognitiveJournalScope,
    actorId: string,
    range: CognitiveReadRange,
  ): Promise<readonly StoredCognitiveEvent[]> {
    const after = range.afterSequence ?? 0n;
    if (
      !Number.isSafeInteger(range.limit) ||
      range.limit < 1 ||
      range.limit > COGNITIVE_READ_LIMIT
    ) {
      throw new RangeError(`limit must be an integer from 1 to ${COGNITIVE_READ_LIMIT}`);
    }
    if (after < 0n) throw new RangeError("afterSequence must not be negative");
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `WITH ${COGNITIVE_OVERLAY_CTE}
         SELECT event_id, actor_id, read_sequence::text AS actor_sequence, event_type,
                schema_version, simulation_time::text AS simulation_time, privacy_class, payload,
                payload_hash
           FROM cognitive_overlay
          WHERE actor_id = $4
            AND read_sequence > $5::bigint
          ORDER BY read_sequence
          LIMIT $6`,
        [scope.tenantId, scope.worldId, scope.timelineId, actorId, after.toString(), range.limit],
      );
      return result.rows.map((row) => decodeStoredCognitiveEvent(row as Row));
    });
  }
}
