import {
  type ConsolidationJobRecord,
  type ConversationParticipant,
  citedSummaryContent,
  type DocumentCandidate,
  decodeCanonicalNode,
  estimateTokens,
  type MemoryCandidate,
  type MemorySource,
  memoryKey,
  operationRefusal,
  type RetrievalPage,
  type RetrievalPageRequest,
  type RuntimeAuthorizationContext,
  type SkillValidationContext,
  type TurnFiber,
  tokensOfBytes,
} from "@clockgrove/application";
import {
  type ActorDisclosure,
  type BeliefFacts,
  type BeliefGround,
  type BeliefRevisedPayload,
  type BrowserScope,
  beliefHow,
  type ConsolidationManifest,
  ConsolidationRefusal,
  type ContextInspectRequest,
  type ContextManifest,
  type ContextManifestEntry,
  DOCUMENT_RETENTION,
  type DocumentChangeReceipt,
  type DocumentOperation,
  type DocumentRefusalCode,
  type DocumentVersionRef,
  type DocumentVersionView,
  type EpisodeFacts,
  episodeWords,
  guessGround,
  guestLabel,
  type HowKnown,
  type KnownFrom,
  MAX_CHANGE_SET_OPERATIONS,
  MAX_DOCUMENT_VERSIONS,
  MAX_FIELD_GUIDE_VERSIONS,
  memorySearchText,
  PACK_GOALS_CHANGE_PREFIX,
  type PerceptionRecordedPayload,
  recalledBeliefText,
  resolveDocumentPath,
  type SummaryEvidence,
  type SummaryProposal,
  withholdingRule,
} from "@clockgrove/contracts";
import { v5 as uuidV5 } from "uuid";
import {
  exactMemoryRows,
  type GuestMaterial,
  type GuestRanking,
  guestRanking,
} from "./exact-memory.js";
import {
  type RecallRow,
  recalledEpisodeHow,
  recalledEpisodeText,
  recallNames,
  visitorNames,
} from "./memory-recall.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { WORLD_COMMAND_TIMEOUTS } from "./postgres-world-command.js";
import { sha256Hex } from "./r2-bucket.js";

import {
  decodeRetrievalCursor,
  encodeRetrievalCursor,
  RETRIEVAL_INDEX_VERSION,
} from "./retrieval-cursor.js";

type Row = Record<string, unknown>;
type RankedMemoryCandidate = MemoryCandidate & { readonly semantic?: string };
interface MemoryRecallState {
  readonly available: boolean;
  readonly selection: { readonly callId: string; readonly selected: string | null } | null;
}

/** Only for substituting existing mentions on the way out. Never include this list in context. */
export interface PlayerMention {
  readonly personaId: string;
  readonly principalId: string;
  readonly worldMembershipId?: string;
  readonly playerName?: string;
}

export async function playerMentions(
  client: PostgreSqlClient,
  { tenantId, worldId, timelineId }: { tenantId: string; worldId: string; timelineId: string },
): Promise<readonly PlayerMention[]> {
  const result = await client.query(
    `SELECT DISTINCT (
       SELECT jsonb_object_agg(field->>0, field#>>'{1,1}')
         FROM jsonb_array_elements(body.value->1) AS field
        WHERE field->>0 IN ('principalId','personaId','worldMembershipId','playerName')
     ) AS identity
       FROM clockgrove.partition_state_rows body
       JOIN clockgrove.timeline_partitions home USING (tenant_id,timeline_id,partition_id)
      WHERE body.tenant_id=$1 AND home.world_id=$2 AND body.timeline_id=$3
        AND body.collection='visitor'`,
    [tenantId, worldId, timelineId],
  );
  return (result.rows as { identity: PlayerMention }[]).map((row) => row.identity);
}

export type MemorySelector = (
  request: TurnFiber,
  callId: string,
  query: string,
  menu: readonly string[],
  signal: AbortSignal,
  participant: ConversationParticipant,
  candidates: readonly MemoryCandidate[],
  players?: readonly PlayerMention[],
) => Promise<string | undefined>;

/** Runtime composition owns the embedding route and its cancellation signal. */
export type QueryEmbedding = (
  text: string,
  signal: AbortSignal,
  /** The principal whose turn asks (issue 270): its vendor safety identifier is derived from it. */
  principal?: { readonly tenantId: string; readonly principalId: string },
  players?: readonly PlayerMention[],
  /** Where the asking session is, whose budgets the call spends. */
  scope?: Pick<BrowserScope, "tenantId" | "worldId" | "timelineId" | "spaceId">,
) => Promise<{
  readonly alias: string;
  readonly version: string;
  readonly vector: readonly number[];
}>;

/** Who proposes a change set: an operator, or the model of one run in its session. */
export type DocumentProposer =
  | { readonly kind: "operator" }
  | {
      readonly kind: "model";
      readonly runId: string;
      readonly sessionId: string;
      /** The turn's reply only: what a skill it proposes is validated against (issue 500). */
      readonly skill?: SkillValidationContext;
    };

export interface DocumentChange {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly actorId: string;
  readonly changeSetId: string;
  readonly principalId: string;
  readonly personaId: string | null;
  readonly proposer: DocumentProposer;
  readonly operations: readonly DocumentOperation[];
}

export type DocumentChangeOutcome =
  | DocumentChangeReceipt
  | {
      readonly changeSetId: string;
      readonly status: "refused";
      readonly code: DocumentRefusalCode;
      /** The operation (from 1) that caused the refusal, when one did. */
      readonly operation: number | null;
    };

class Refusal extends Error {
  constructor(
    readonly code: DocumentRefusalCode,
    readonly operation: number | null,
  ) {
    super(code);
  }
}

/** SQL refusals of 0037's guards, as change-set refusal codes. */
const GUARD_CODES: Readonly<Record<string, DocumentRefusalCode>> = {
  CG022: "document_limit_reached",
  CG023: "write_class_refused",
  CG024: "version_conflict",
  // Row-level security refused the row: the actor is outside the caller's spaces (issue 1236).
  "42501": "document_not_found",
};

const tellersOf = (ways: readonly HowKnown[]): string[] =>
  ways.flatMap((how) =>
    how.way === "told"
      ? [how.tellerId]
      : how.way === "guessed"
        ? tellersOf(how.from.flatMap(({ how: known }) => known ?? []))
        : [],
  );

/**
 * Governed actor documents over migration 0037. A change set is all or nothing: it runs in a
 * savepoint of the caller's transaction, and a refusal rolls its writes back and records the
 * refused change set as evidence instead. The guards in SQL hold write classes, version order and
 * limits for every writer; these checks name the refusal first.
 */
export class PostgreSqlActorDocuments {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly embedQuery?: QueryEmbedding,
    /** The wall clock retrieval's statement deadline follows: the runtime's, or the platform's. */
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * A bound on one read's statements, `WORLD_COMMAND_TIMEOUTS.statementTimeoutMs` after now on
   * `now`: each call sets the time left as the statement deadline. Once `now` has passed the
   * deadline it refuses the next statement as PostgreSQL's cancellation does (`57014`) instead of
   * issuing it, so a test clock that passes the deadline times the read out without a real wait.
   */
  private statementBound(
    deadline = this.now() + WORLD_COMMAND_TIMEOUTS.statementTimeoutMs,
  ): () => Promise<void> {
    return async () => {
      const left = Math.ceil(deadline - this.now());
      if (left <= 0)
        throw Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014",
        });
      await this.client.query("SELECT set_config('statement_timeout', $1, true)", [`${left}ms`]);
    };
  }

  /** An operator change set in its own transaction. */
  change(
    authorization: RuntimeAuthorizationContext,
    change: DocumentChange,
  ): Promise<DocumentChangeOutcome> {
    return withClientTransaction(this.client, { authorization }, () => this.apply(change));
  }

  /**
   * Adopts a cited actor summary under the world's system principal. The manifest is read from
   * the canonical job, never supplied by a model or caller. PostgreSQL rechecks source membership,
   * scope, payload hashes and the exact rendered content while appending the version.
   */
  summarize(
    authorization: RuntimeAuthorizationContext,
    request: Omit<DocumentChange, "proposer" | "operations" | "personaId"> & {
      readonly consolidationId: string;
      readonly path: string;
      readonly expectedVersion?: number;
      readonly proposal: SummaryProposal;
    },
  ): Promise<DocumentChangeOutcome> {
    return withClientTransaction(this.client, { authorization }, () =>
      this.summarizeInTransaction(authorization, request),
    );
  }

  /** Uses the caller's world-system transaction, so adoption and job commit are atomic. */
  async summarizeInTransaction(
    authorization: RuntimeAuthorizationContext,
    request: Omit<DocumentChange, "proposer" | "operations" | "personaId"> & {
      readonly consolidationId: string;
      readonly path: string;
      readonly expectedVersion?: number;
      readonly proposal: SummaryProposal;
    },
  ): Promise<DocumentChangeOutcome> {
    if (
      authorization.principalId !== `system:world:${request.worldId}` ||
      request.principalId !== authorization.principalId ||
      authorization.tenantId !== request.tenantId
    )
      return {
        changeSetId: request.changeSetId,
        status: "refused",
        code: "write_class_refused",
        operation: 1,
      };
    const refuse = async (code: DocumentRefusalCode): Promise<DocumentChangeOutcome> => {
      // Validation refusal is durable evidence, without retaining rejected model text.
      try {
        await this.record(
          {
            ...request,
            personaId: null,
            proposer: { kind: "operator" },
            operations: [{ op: "create", path: request.path, content: "" }],
          },
          "refused",
          new Refusal(code, 1),
        );
      } catch (error) {
        if (!(error instanceof Refusal) || error.code !== "change_set_reused") throw error;
        return {
          changeSetId: request.changeSetId,
          status: "refused",
          code: error.code,
          operation: null,
        };
      }
      return { changeSetId: request.changeSetId, status: "refused", code, operation: 1 };
    };
    if (
      resolveDocumentPath(request.path)?.kind !==
      ("guide" in request.proposal ? "field-guide" : "summary")
    )
      return refuse("document_path_invalid");
    const found = await this.client.query(
      `SELECT manifest FROM clockgrove.consolidation_jobs
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4
            AND consolidation_id=$5 AND state IN ('manifested','decided','committed')`,
      [
        request.tenantId,
        request.worldId,
        request.timelineId,
        request.actorId,
        request.consolidationId,
      ],
    );
    const manifest = (found.rows[0] as Row | undefined)?.manifest as
      | ConsolidationManifest
      | undefined;
    if (manifest === undefined || manifest === null) return refuse("document_scope_refused");
    let content: string;
    try {
      content = citedSummaryContent(request.proposal, manifest);
    } catch (error) {
      if (error instanceof ConsolidationRefusal) return refuse("document_scope_refused");
      if (error instanceof RangeError) return refuse("document_too_large");
      throw error;
    }
    const evidence: SummaryEvidence = {
      consolidationId: request.consolidationId,
      ...request.proposal,
    };
    const change: DocumentChange = {
      ...request,
      personaId: null,
      proposer: { kind: "operator" },
      operations: [
        request.expectedVersion === undefined
          ? { op: "create", path: request.path, content }
          : {
              op: "patch",
              path: request.path,
              content,
              expectedVersion: request.expectedVersion,
            },
      ],
    };
    return this.applyValidated(change, evidence);
  }

  /** Adopts scope-owned output using the same governed heads, versions and SQL validation gate. */
  async summarizeScopeInTransaction(
    authorization: RuntimeAuthorizationContext,
    job: ConsolidationJobRecord,
  ): Promise<DocumentChangeOutcome> {
    const changeSetId = `summary:${job.consolidationId}`;
    const refused = (code: DocumentRefusalCode): DocumentChangeOutcome => ({
      changeSetId,
      status: "refused",
      code,
      operation: 1,
    });
    if (
      job.actorId !== null ||
      job.audience === undefined ||
      job.manifest === null ||
      job.summary == null ||
      authorization.tenantId !== job.tenantId ||
      authorization.principalId !== `system:world:${job.worldId}`
    )
      return refused("document_scope_refused");
    let content: string;
    try {
      content = citedSummaryContent(job.summary, job.manifest);
    } catch (error) {
      if (error instanceof ConsolidationRefusal) return refused("document_scope_refused");
      if (error instanceof RangeError) return refused("document_too_large");
      throw error;
    }
    const route = [job.tenantId, job.worldId, job.timelineId, job.audience.kind, job.audience.id];
    await this.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      JSON.stringify(["scope-summary", ...route]),
    ]);
    const found = await this.client.query(
      `SELECT document_id,current_version,scope_space_id FROM clockgrove.actor_documents
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND audience_kind=$4 AND audience_id=$5
         AND actor_id IS NULL AND path='summaries/consolidation.md'`,
      route,
    );
    const current = found.rows[0] as Row | undefined;
    const documentId =
      current?.document_id ?? `document-${uuidV5(JSON.stringify(route), uuidV5.URL)}`;
    const version = Number(current?.current_version ?? 0) + 1;
    const storageSpaceId = current?.scope_space_id ?? job.spaceId;
    if (version > MAX_DOCUMENT_VERSIONS) return refused("version_limit_reached");
    await this.client.query(
      `INSERT INTO clockgrove.document_change_sets (tenant_id,change_set_id,world_id,timeline_id,actor_id,audience_kind,audience_id,scope_space_id,proposer,principal_id,status,operation_count)
       VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,'operator',$8,'committed',1)`,
      [
        job.tenantId,
        changeSetId,
        job.worldId,
        job.timelineId,
        job.audience.kind,
        job.audience.id,
        storageSpaceId,
        authorization.principalId,
      ],
    );
    if (current === undefined)
      await this.client.query(
        `INSERT INTO clockgrove.actor_documents (tenant_id,document_id,world_id,timeline_id,actor_id,audience_kind,audience_id,scope_space_id,path,kind,write_class,privacy_class)
       VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,'summaries/consolidation.md','summary','governed','public_scene')`,
        [
          job.tenantId,
          documentId,
          job.worldId,
          job.timelineId,
          job.audience.kind,
          job.audience.id,
          storageSpaceId,
        ],
      );
    await this.client.query(
      `INSERT INTO clockgrove.actor_document_versions (tenant_id,document_id,version,world_id,timeline_id,actor_id,audience_kind,audience_id,scope_space_id,state,content,byte_length,source_hash,change_set_id,summary_evidence,privacy_class)
       VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,'active',$9,octet_length($9),encode(sha256(convert_to($9,'UTF8')),'hex'),$10,$11::jsonb,'public_scene')`,
      [
        job.tenantId,
        documentId,
        version,
        job.worldId,
        job.timelineId,
        job.audience.kind,
        job.audience.id,
        storageSpaceId,
        content,
        changeSetId,
        JSON.stringify({ consolidationId: job.consolidationId, sentences: job.summary.sentences }),
      ],
    );
    return {
      changeSetId,
      status: "committed",
      documents: [
        {
          documentId: String(documentId),
          path: "summaries/consolidation.md",
          version,
          state: "active",
          sourceHash: await sha256Hex(new TextEncoder().encode(content)),
        },
      ],
    };
  }

  /** Authorization runs under RLS before any shared text or citations leave persistence. */
  async scopedSummaries(
    authorization: RuntimeAuthorizationContext,
    scope: {
      readonly tenantId: string;
      readonly worldId: string;
      readonly timelineId: string;
      readonly spaceId: string;
    },
  ): Promise<
    readonly {
      readonly documentId: string;
      readonly content: string;
      readonly audience: { readonly kind: string; readonly id: string };
    }[]
  > {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT version.document_id,version.content,version.audience_kind,version.audience_id
           FROM clockgrove.scoped_summary_heads($1,$2,$3,$4,true) head
           JOIN clockgrove.actor_document_versions version
             ON (version.tenant_id,version.document_id,version.version)=($1,head.document_id,head.version)
          ORDER BY version.document_id`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
      );
      return (result.rows as Row[]).map((row) => ({
        documentId: String(row.document_id),
        content: String(row.content),
        audience: { kind: String(row.audience_kind), id: String(row.audience_id) },
      }));
    });
  }

  /** Install one placed actor's pack-authored goals with the calling operator's authority. */
  async initializePackGoals(
    authorization: RuntimeAuthorizationContext,
    actor: Omit<DocumentChange, "operations" | "changeSetId" | "proposer"> & {
      readonly proposer: { readonly kind: "operator" };
    },
    spaceId: string,
  ): Promise<DocumentChangeOutcome> {
    const scope = [actor.tenantId, actor.worldId, actor.timelineId, actor.actorId];
    const digest = await sha256Hex(new TextEncoder().encode(JSON.stringify(scope)));
    const changeSetId = `${PACK_GOALS_CHANGE_PREFIX}${digest}`;
    return withClientTransaction(this.client, { authorization }, async () => {
      const source = await this.client.query(
        `SELECT resource.content
           FROM clockgrove_birth.pack_installations AS installation
           JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
           JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
          WHERE installation.tenant_id=$1 AND installation.world_id=$2
            AND timeline.timeline_id=$3 AND timeline.kind='live' AND timeline.state='active'
            AND resource.resource_kind='actors' AND resource.resource_id=$4`,
        scope,
      );
      // Different unplaced versions can share an actor id. Only a placed definition materializes
      // an actor at genesis; two placed definitions would leave the requested owner ambiguous.
      const placed = source.rows
        .map((row) => {
          const bytes = (row as Row).content;
          if (!(bytes instanceof Uint8Array))
            throw new TypeError("Malformed installed actor bytes");
          return JSON.parse(new TextDecoder().decode(bytes)) as {
            id: string;
            placement?: { space: { id: string } };
            initialGoals?: string;
          };
        })
        .filter((actor) => actor.placement !== undefined);
      const definition = placed.length === 1 ? placed[0] : undefined;
      if (
        definition?.id !== actor.actorId ||
        definition?.placement?.space?.id !== spaceId ||
        typeof definition?.initialGoals !== "string"
      )
        return { status: "refused", changeSetId, operation: null, code: "document_not_found" };

      // Concurrent setup calls serialize on the same stable change. A later edit or archive stays
      // intact: return the immutable version-one receipt, never write the initial text a second time.
      await this.client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [changeSetId]);
      const existing = await this.client.query(
        `SELECT change.status, change.refusal_code, change.refused_operation,
                version.document_id, version.source_hash
           FROM clockgrove.document_change_sets AS change
           LEFT JOIN (clockgrove.actor_document_versions AS version
                      JOIN clockgrove.actor_documents AS document USING (tenant_id, document_id))
             ON version.tenant_id=change.tenant_id AND version.change_set_id=change.change_set_id
            AND version.version=1 AND document.path='goals.md' AND version.content=$6
          WHERE change.tenant_id=$1 AND change.world_id=$2 AND change.timeline_id=$3
            AND change.actor_id=$4 AND change.change_set_id=$5`,
        [...scope, changeSetId, definition.initialGoals],
      );
      const first = existing.rows[0] as Row | undefined;
      if (first?.status === "refused")
        return {
          status: "refused",
          changeSetId,
          code: first.refusal_code as DocumentRefusalCode,
          operation: first.refused_operation === null ? null : Number(first.refused_operation),
        };
      if (first?.document_id != null)
        return {
          status: "committed",
          changeSetId,
          documents: [
            {
              documentId: String(first.document_id),
              path: "goals.md",
              state: "active",
              version: 1,
              sourceHash: String(first.source_hash),
            },
          ],
        };
      return this.apply({
        ...actor,
        changeSetId,
        operations: [{ op: "create", path: "goals.md", content: definition.initialGoals }],
      });
    });
  }

  /** Applies a change set inside the caller's transaction, or records its refusal there. */
  async apply(change: DocumentChange): Promise<DocumentChangeOutcome> {
    return this.applyValidated(change);
  }

  private async applyValidated(
    change: DocumentChange,
    summary?: SummaryEvidence,
  ): Promise<DocumentChangeOutcome> {
    await this.client.query("SAVEPOINT document_change_set");
    try {
      const documents = await this.write(change, summary);
      await this.client.query("RELEASE SAVEPOINT document_change_set");
      return { changeSetId: change.changeSetId, status: "committed", documents };
    } catch (error) {
      await this.client.query("ROLLBACK TO SAVEPOINT document_change_set");
      const refusal = refusalOf(error);
      if (refusal === undefined) throw error;
      // A reused ID already names its own evidence; any other refusal is recorded.
      if (refusal.code !== "change_set_reused") await this.record(change, "refused", refusal);
      return {
        changeSetId: change.changeSetId,
        status: "refused",
        code: refusal.code,
        operation: refusal.operation,
      };
    }
  }

  /** Metadata of the actor documents visible in this session, before any text is read. */
  async candidates(tenantId: string, sessionId: string): Promise<readonly DocumentCandidate[]> {
    const found = await this.client.query(
      `SELECT * FROM clockgrove.actor_context_candidates($1, $2)`,
      [tenantId, sessionId],
    );
    const guides = await this.client.query("SELECT * FROM clockgrove.shared_guide_context($1,$2)", [
      tenantId,
      sessionId,
    ]);
    return this.projectCandidates(found.rows as Row[], guides.rows as Row[]);
  }

  async projectCandidates(documents: Row[], guides: Row[]): Promise<readonly DocumentCandidate[]> {
    const projected = await Promise.all(
      guides.slice(0, Math.max(0, 256 - documents.length)).map(async (row) => ({
        documentId: String(row.document_id),
        version: Number(row.version),
        path: `shared-guides/${String(row.document_id)}@${Number(row.version)}`,
        kind: "field-guide" as const,
        writeClass: "actor_writable" as const,
        sessionId: null,
        foreignSession: false,
        scope: "actor" as const,
        state: "active" as const,
        sourceHash: await sha256Hex(new TextEncoder().encode(String(row.content))),
        tokens: tokensOfBytes(new TextEncoder().encode(String(row.content)).length),
      })),
    );
    return [
      ...projected,
      ...documents.map((row) => ({
        documentId: String(row.document_id),
        path: String(row.path),
        kind: row.kind as DocumentCandidate["kind"],
        writeClass: row.write_class as DocumentCandidate["writeClass"],
        sessionId: row.session_id === null ? null : String(row.session_id),
        foreignSession: row.foreign_session === true,
        scope: row.scope as "actor" | "relationship" | "space" | "world",
        state: row.state as DocumentCandidate["state"],
        version: Number(row.version),
        sourceHash: row.source_hash === null ? null : String(row.source_hash),
        tokens: row.byte_length === null ? null : tokensOfBytes(Number(row.byte_length)),
      })),
    ];
  }

  /** The named versions' texts in one read, as RLS admits them; a hidden one is absent. */
  async contents(
    tenantId: string,
    versions: readonly { readonly documentId: string; readonly version: number }[],
    sessionId?: string,
  ): Promise<ReadonlyMap<string, string>> {
    if (versions.length === 0) return new Map();
    const session =
      sessionId === undefined
        ? undefined
        : await this.client.query(
            "SELECT timeline_id FROM clockgrove.conversation_sessions WHERE tenant_id=$1 AND session_id=$2",
            [tenantId, sessionId],
          );
    const timelineId = (session?.rows[0] as Row | undefined)?.timeline_id;
    return this.withDocumentTimeline(typeof timelineId === "string" ? timelineId : "", () =>
      this.documentContents(tenantId, versions, sessionId),
    );
  }

  private async documentContents(
    tenantId: string,
    versions: readonly { readonly documentId: string; readonly version: number }[],
    sessionId?: string,
  ): Promise<ReadonlyMap<string, string>> {
    const found = await this.client.query(
      `SELECT version.document_id, version.version, version.content
         FROM clockgrove.actor_document_versions AS version
         JOIN unnest($2::text[], $3::integer[]) AS wanted (document_id, version)
           ON wanted.document_id = version.document_id AND wanted.version = version.version
        WHERE version.tenant_id = $1`,
      [tenantId, versions.map((v) => v.documentId), versions.map((v) => v.version)],
    );
    const rows = [...found.rows] as Row[];
    if (sessionId !== undefined) {
      const projected = await this.client.query(
        "SELECT * FROM clockgrove.shared_guide_context($1,$2)",
        [tenantId, sessionId],
      );
      for (const row of projected.rows as Row[]) {
        if (
          versions.some(
            (v) => v.documentId === row.document_id && v.version === Number(row.version),
          )
        )
          rows.push(row);
      }
    }
    return new Map(
      rows.map((row) => [`${String(row.document_id)}@${Number(row.version)}`, String(row.content)]),
    );
  }

  get usesEmbeddings() {
    return !!this.embedQuery;
  }

  /** Only the accepted turn can spend its recall allowance. Never hold a transaction
   * while asking the provider, or send a query for a replay or an exact hit. */
  async guestEmbedding(
    participant: ConversationParticipant,
    request: TurnFiber,
    query: string,
    players: readonly PlayerMention[],
    ranking: GuestRanking,
  ) {
    const remaining = ranking.deadline - this.now();
    if (!this.embedQuery || ranking.exact.length || ranking.access !== "readable" || remaining <= 0)
      return null;
    try {
      return await this.embedQuery(
        query,
        AbortSignal.timeout(
          Math.ceil(Math.min(remaining, WORLD_COMMAND_TIMEOUTS.statementTimeoutMs / 3)),
        ),
        { tenantId: participant.tenantId, principalId: participant.principalId },
        [participant, ...players],
        request.scope,
      );
    } catch {
      return null;
    }
  }

  rankGuest(
    read: <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>,
    participant: ConversationParticipant,
    worldId: string,
    sessionId: string,
    text: string,
    disclosure?: ActorDisclosure,
  ) {
    if (disclosure?.retrievalScopes?.length === 0) return undefined;
    // The driver bounds connect and query separately. Share one wait budget across both
    // and observe failures even when begin discards this speculative read.
    const timeout = WORLD_COMMAND_TIMEOUTS.statementTimeoutMs;
    const deadline = this.now() + timeout;
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<"unavailable">((resolve) => {
      timer = setTimeout(() => resolve("unavailable"), timeout);
    });
    const ranking = read((client) =>
      guestRanking(client, participant, worldId, sessionId, text, deadline, disclosure),
    ).then((rows) => ({ ...rows, completedAt: this.now() }));
    return Promise.race([ranking, expired])
      .catch(() => "unavailable" as const)
      .finally(() => clearTimeout(timer));
  }

  /**
   * The turn's retrieved memories (issue 486, migration 0098): the session actor's own current
   * beliefs, direct episodes and attributed testimony in scope, ranked, at most
   * `RETRIEVAL_CANDIDATE_LIMIT`. For a pack that declares disclosure, the scoped indexed text is
   * used to mark policy exclusions and discarded. Only disclosed candidates reach `admit`. The included texts are read by `memoryKey`. A guest lexical ranking can arrive from a separate read-only statement. Remaining reads run in a savepoint under the
   * runtime's statement bound (`WORLD_COMMAND_TIMEOUTS.statementTimeoutMs` on the injected clock),
   * each statement getting the time left. A read that fails, or is cancelled at the deadline
   * (`57014`), answers `unavailable`, as does a caller with no membership in force in the world
   * (`memoryAccess`); the turn's own transaction goes on. Successful transactional searches
   * retain the rebuildable cache in the caller's transaction; failures roll back the cache and
   * restore the caller's statement deadline.
   */
  async retrieve(
    tenantId: string,
    sessionId: string,
    query: string,
    admit: (candidates: readonly MemoryCandidate[]) => readonly MemoryCandidate[],
    disclosure?: ActorDisclosure,
    signal: AbortSignal = new AbortController().signal,
    principalId?: string,
    turn?: {
      request: TurnFiber;
      participant: ConversationParticipant;
      select: MemorySelector | undefined;
      recall?: MemoryRecallState;
      quiet?: readonly unknown[];
      ranking?: GuestRanking;
      material?: GuestMaterial;
      embedding?: Awaited<ReturnType<QueryEmbedding>> | null;
      players?: readonly PlayerMention[];
    },
  ): Promise<
    | {
        readonly candidates: readonly RankedMemoryCandidate[];
        /** Ranked metadata, including exclusions, solely for the context manifest. */
        readonly manifestEntries?: readonly RankedMemoryCandidate[];
        readonly texts: ReadonlyMap<string, string>;
        readonly vectorUnavailable?: boolean;
        readonly selectionCallId?: string;
        readonly selectionSucceeded?: boolean;
      }
    | "unavailable"
  > {
    signal.throwIfAborted();
    const scopes = (["actor", "space", "world"] as const).filter(
      (scope) =>
        disclosure?.retrievalScopes === undefined || disclosure.retrievalScopes.includes(scope),
    );
    if (scopes.length === 0) return { candidates: [], texts: new Map() };
    const ranking = turn?.ranking;
    if (ranking) {
      if (ranking.access === "unavailable" || this.now() >= ranking.deadline) return "unavailable";
      if (!turn?.embedding && !ranking.exact.length && !ranking.lexical.length)
        return {
          candidates: [],
          texts: new Map(),
          vectorUnavailable: ranking.access === "readable",
        };
    }
    const material = turn?.material;
    const bound = material
      ? async () => {
          if (ranking && this.now() >= ranking.deadline)
            throw new Error("Memory retrieval deadline");
        }
      : this.statementBound(ranking?.deadline);
    const previousTimeout = material
      ? undefined
      : await this.client.query("SHOW statement_timeout");
    let completed = false;
    if (!material) await this.client.query("SAVEPOINT actor_memory_retrieval");
    try {
      await bound();
      const access = turn?.ranking?.access ?? (await this.memoryAccess(tenantId, sessionId));
      if (access === "unavailable") return access;
      if (access !== "readable") return { candidates: [], texts: new Map() };
      // A selector can settle before the run and its manifest have been committed.
      const recallState = async (request: TurnFiber) => {
        const result = await this.client.query(
          "SELECT clockgrove.memory_recall_state($1,$2,$3,$4) AS state",
          [tenantId, sessionId, request.messageId, request.leaseEpoch],
        );
        return (result.rows[0] as { state: MemoryRecallState }).state;
      };
      const state = turn ? (turn.recall ?? (await recallState(turn.request))) : undefined;
      const quiet = turn ? await this.quietFor(turn.request, turn.quiet) : new Set<string>();
      let selection = state?.selection;
      const exact =
        turn && !selection
          ? (turn.ranking?.exact ??
            (await exactMemoryRows(
              this.client,
              tenantId,
              sessionId,
              query,
              scopes,
              disclosure,
              turn.request.messageId,
            )))
          : [];
      let vectorUnavailable =
        !!turn &&
        !exact.length &&
        (!this.embedQuery || !state?.available || !!selection || turn?.embedding === null);
      // Reserve a third of the statement deadline for the SQL reads and lexical recovery.
      const modelSignal = () =>
        AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.floor(WORLD_COMMAND_TIMEOUTS.statementTimeoutMs / 3)),
        ]);
      let embedding = turn?.embedding ?? undefined;
      if (!embedding && !exact.length && !vectorUnavailable && this.embedQuery !== undefined) {
        try {
          embedding = await this.embedQuery(
            query,
            turn ? modelSignal() : signal,
            principalId === undefined ? undefined : { tenantId, principalId },
            turn
              ? [turn.participant, ...(await playerMentions(this.client, turn.request.scope))]
              : [],
            turn?.request.scope ?? (await this.sessionScope(tenantId, sessionId)),
          );
          signal.throwIfAborted();
        } catch (error) {
          signal.throwIfAborted();
          if (!turn && error instanceof Error && error.name === "AbortError") throw error;
          vectorUnavailable = true;
        }
      }
      await bound();
      const ranked = async (embedding?: Awaited<ReturnType<QueryEmbedding>>) => {
        if (!embedding && turn?.ranking) return turn.ranking.lexical;
        const rows: Row[] = [];
        for (const scope of scopes) {
          await bound();
          const rules =
            scope === "actor" && disclosure?.withhold.length
              ? disclosure.withhold
              : turn && embedding
                ? []
                : undefined;
          const lexical = embedding === undefined && !rules;
          const cached = await this.client.query(
            lexical
              ? "SELECT clockgrove.turn_retrieval_candidates($1,$2,$3,$4) AS candidates"
              : rules
                ? "SELECT clockgrove.turn_vector_candidates($1,$2,$3,$4,$5,$6,$7::public.vector,$8::jsonb) AS candidates"
                : "SELECT clockgrove.turn_vector_candidates($1,$2,$3,$4,$5,$6,$7::public.vector) AS candidates",
            lexical
              ? [tenantId, sessionId, scope, query]
              : [
                  tenantId,
                  sessionId,
                  scope,
                  query,
                  embedding?.alias ?? null,
                  embedding?.version ?? null,
                  embedding ? JSON.stringify(embedding.vector) : null,
                  ...(rules ? [JSON.stringify(rules)] : []),
                ],
          );
          // SQL ranks the entire authorized scope before applying the candidate limit.
          const scoped = (cached.rows[0] as Row).candidates as Row[] | null;
          if (scoped === null) throw new Error("Memory embedding route unavailable");
          rows.push(...scoped);
        }
        return rows;
      };
      let rows: Row[] | undefined = exact.length ? exact : undefined;
      if (embedding !== undefined) {
        await this.client.query("SAVEPOINT turn_vector_ranking");
        try {
          rows = await ranked(embedding);
        } catch {
          await this.client.query("ROLLBACK TO SAVEPOINT turn_vector_ranking");
          signal.throwIfAborted();
          vectorUnavailable = true;
        }
        await this.client.query("RELEASE SAVEPOINT turn_vector_ranking");
      }
      const candidate = (row: Row): RankedMemoryCandidate => {
        const kind = row.source_kind as MemoryCandidate["kind"];
        const withheldBy =
          disclosure?.retrievalScopes !== undefined &&
          !disclosure.retrievalScopes.includes(row.scope as "actor" | "space" | "world")
            ? "scope_policy"
            : disclosure === undefined || kind === "source"
              ? undefined
              : typeof row.withheld_by === "string"
                ? row.withheld_by
                : withholdingRule(disclosure, kind, String(row.disclosure_text));
        return {
          kind,
          scope: row.scope as "actor" | "space" | "world",
          ...(row.chunk_ordinal === null ? {} : { chunkOrdinal: Number(row.chunk_ordinal) }),
          sourceId: String(row.source_id),
          revision: Number(row.revision),
          indexVersion: RETRIEVAL_INDEX_VERSION,
          sourceHash: String(row.source_hash),
          tokens: tokensOfBytes(Number(row.byte_length)),
          score: Number(row.rank),
          relationship: Number(row.relationship),
          ...(row.semantic == null ? {} : { semantic: String(row.semantic) }),
          ...(withheldBy === undefined ? {} : { withheldBy }),
        };
      };
      // Recalled words can differ from the index, so every budget check
      // (overflow, menu, restored selection, admission) costs a memory by its recalled text: the
      // whole one, or its cut one when only that fits the context.
      const recalled = new Map<string, string>();
      const estimate = async (
        entries: readonly RankedMemoryCandidate[],
      ): Promise<RankedMemoryCandidate[]> => {
        if (turn && quiet.size) {
          await bound();
          const silent = await this.silentMemories(turn.request, entries, quiet);
          entries = entries.map((item) =>
            silent.has(item.sourceId) ? { ...item, withheldBy: "stance:quiet" } : item,
          );
        }
        const memories = entries.filter(
          (item) => item.withheldBy === undefined && item.kind !== "source",
        );
        if (memories.length) {
          await bound();
          const renderings = material
            ? this.renderRows(material.facts, recallNames(material.policy))
            : await this.memoryRenderings(tenantId, sessionId, memories);
          for (const item of memories) {
            const texts = renderings.get(memoryKey(item));
            if (texts === undefined) continue;
            const fits = (text: string) =>
              admit([{ ...item, tokens: estimateTokens(text) }]).length > 0;
            // Only an episode that also has a cut rendering leaves a choice.
            const text = texts.length > 1 ? texts.find(fits) : undefined;
            recalled.set(memoryKey(item), text ?? texts[0]);
          }
        }
        return entries.map((item) => {
          const text = item.withheldBy === undefined ? recalled.get(memoryKey(item)) : undefined;
          return text === undefined ? item : { ...item, tokens: estimateTokens(text) };
        });
      };
      // Recheck current authorization, disclosure, revision and hash. The old menu
      // position may now belong to a different memory.
      const restore = async (selected: string): Promise<Row[] | undefined> => {
        const saved: MemoryCandidate = JSON.parse(selected);
        if (saved.scope && scopes.includes(saved.scope)) {
          await bound();
          const result = await this.client.query(
            "SELECT clockgrove.turn_vector_candidates($1,$2,$3,$4,NULL,NULL,NULL,$5::jsonb,$6::jsonb) AS candidates",
            [
              tenantId,
              sessionId,
              saved.scope,
              query,
              JSON.stringify(disclosure?.withhold ?? []),
              selected,
            ],
          );
          const [current] = (result.rows[0] as Row).candidates as Row[];
          const [item] = current ? await estimate([candidate(current)]) : [];
          if (current && item && item.withheldBy === undefined && admit([item]).length) {
            return [{ ...current, semantic: saved.semantic }];
          }
        }
        return undefined;
      };
      if (selection?.selected) {
        rows = await restore(selection.selected);
        vectorUnavailable = !rows;
      }
      let manifestEntries = await estimate((rows ?? (await ranked())).map(candidate));
      const disclosed = () => manifestEntries.filter((item) => item.withheldBy === undefined);
      let selectionCallId = selection?.callId;
      let selectionSucceeded = !!selection?.selected;
      if (
        turn &&
        embedding &&
        !vectorUnavailable &&
        disclosed().some((item) => item.semantic !== undefined) &&
        admit(disclosed()).length < disclosed().length
      ) {
        const menu = disclosed().filter((item) => admit([item]).length);
        let picked: RankedMemoryCandidate | undefined;
        if (menu.length && turn.select) {
          await bound();
          const texts = await this.memories(tenantId, sessionId, menu);
          const options = menu.map((item) => texts.get(memoryKey(item)));
          if (options.every((text): text is string => text !== undefined)) {
            selectionCallId = `memory-selection:${crypto.randomUUID()}`;
            try {
              const answer = await turn.select(
                turn.request,
                selectionCallId,
                query,
                options,
                modelSignal(),
                turn.participant,
                menu,
                turn.players ?? (await playerMentions(this.client, turn.request.scope)),
              );
              picked = menu.find((_, index) => answer === `m${index}`);
            } catch {
              signal.throwIfAborted();
            }
          }
        }
        if (picked) {
          selectionSucceeded = true;
          manifestEntries = manifestEntries.map((item) =>
            item === picked || item.withheldBy !== undefined
              ? item
              : { ...item, notSelected: true },
          );
        } else {
          // Another claimant may have reserved and settled since our initial read.
          if (selectionCallId) {
            await bound();
            selection = (await recallState(turn.request)).selection;
            selectionCallId = selection?.callId ?? selectionCallId;
          }
          selectionSucceeded = !!selection?.selected;
          const restored = selection?.selected ? await restore(selection.selected) : undefined;
          vectorUnavailable = !restored;
          manifestEntries = await estimate((restored ?? (await ranked())).map(candidate));
        }
      }
      await bound();
      const candidates = disclosed();
      const admitted = admit(candidates);
      const rest = admitted.filter((item) => item.kind === "source");
      const texts = new Map([
        ...(rest.length ? await this.memories(tenantId, sessionId, rest) : []),
        ...admitted.flatMap((item) => {
          const text = recalled.get(memoryKey(item));
          return text === undefined ? [] : [[memoryKey(item), text] as const];
        }),
      ]);
      completed = true;
      return {
        candidates,
        ...(manifestEntries.length > candidates.length ? { manifestEntries } : {}),
        texts,
        ...(selectionCallId ? { selectionCallId, selectionSucceeded } : {}),
        ...(vectorUnavailable && (turn || candidates.length > 0)
          ? { vectorUnavailable: true }
          : {}),
      };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      return "unavailable";
    } finally {
      if (previousTimeout) {
        if (!completed) await this.client.query("ROLLBACK TO SAVEPOINT actor_memory_retrieval");
        await this.client.query("RELEASE SAVEPOINT actor_memory_retrieval");
        await this.client.query("SELECT set_config('statement_timeout', $1, true)", [
          String((previousTimeout.rows[0] as Row).statement_timeout),
        ]);
      }
    }
  }

  /**
   * Whether the session's actor memories are `readable` to the caller, `absent` (a dead actor, or
   * one outside the caller's spaces: reads as no matches and reveals nothing), or `unavailable`
   * because the caller holds no membership in force in the world (issue 1294), from
   * `clockgrove.actor_memory_access`. A session hidden from the caller reads as `absent`.
   */
  private async memoryAccess(
    tenantId: string,
    sessionId: string,
  ): Promise<"readable" | "absent" | "unavailable"> {
    const found = await this.client.query(
      "SELECT clockgrove.actor_memory_access($1,$2) AS access",
      [tenantId, sessionId],
    );
    const access = (found.rows[0] as Row | undefined)?.access;
    return access === "readable" || access === "unavailable" ? access : "absent";
  }

  /** Resumes a bounded snapshot, reauthorizing exact source versions instead of reranking. */
  async retrievePage(
    tenantId: string,
    sessionId: string,
    query: string,
    admit: (candidates: readonly MemoryCandidate[]) => readonly MemoryCandidate[],
    page: RetrievalPageRequest,
    disclosure?: ActorDisclosure,
  ): Promise<RetrievalPage | "unavailable"> {
    if (
      !Number.isSafeInteger(page.limit) ||
      page.limit < 1 ||
      page.limit > 60 ||
      page.signingKey.length !== 32
    )
      throw new Error("invalid retrieval page options");
    const binding = await sha256Hex(
      new TextEncoder().encode(
        JSON.stringify([tenantId, sessionId, query, disclosure ?? null, page.limit]),
      ),
    );
    const bound = this.statementBound();
    const previousTimeout = await this.client.query("SHOW statement_timeout");
    let completed = false;
    await this.client.query("SAVEPOINT retrieval_page");
    try {
      await bound();
      const access = await this.memoryAccess(tenantId, sessionId);
      if (access === "unavailable") return access;
      if (access !== "readable")
        return { candidates: [], texts: new Map(), indexVersion: RETRIEVAL_INDEX_VERSION };
      const snapshot =
        page.cursor === undefined
          ? undefined
          : await decodeRetrievalCursor(page.cursor, page.signingKey, binding);
      const first =
        snapshot === undefined
          ? await this.retrieve(tenantId, sessionId, query, () => [], disclosure)
          : undefined;
      if (first === "unavailable") return first;
      const candidates = snapshot?.candidates ?? first!.candidates;
      const offset = snapshot?.offset ?? 0;
      const end = Math.min(offset + page.limit, candidates.length);
      const selected = candidates.slice(offset, end);
      await bound();
      const authorization = await this.client.query(
        "SELECT clockgrove.turn_source_authorized($1,$2) AS sources, EXISTS(SELECT 1 FROM clockgrove.conversation_sessions WHERE tenant_id=$1 AND session_id=$2 AND state<>'deleted' AND clockgrove.runtime_can_access(tenant_id,privacy_class) AND clockgrove.runtime_conversation_participant($1,$2)) AS session",
        [tenantId, sessionId],
      );
      const authorized = authorization.rows[0] as Row;
      if (snapshot !== undefined && candidates.some((candidate) => candidate.relationship > 0)) {
        const rankingAuthority = await this.client.query(
          `SELECT clockgrove.runtime_can_access($1, 'private_cognition')
             AND clockgrove.runtime_world_cognition_reader($1, world_id) AS allowed
           FROM clockgrove.conversation_sessions WHERE tenant_id=$1 AND session_id=$2`,
          [tenantId, sessionId],
        );
        if ((rankingAuthority.rows[0] as Row | undefined)?.allowed !== true) return "unavailable";
      }
      const visible =
        authorized.session === true
          ? selected.filter(
              (candidate) =>
                candidate.withheldBy === undefined &&
                (candidate.scope === "actor" || authorized.sources === true),
            )
          : [];
      await bound();
      const sourceScopes = await this.client.query(
        `SELECT DISTINCT wanted.source_id, wanted.scope
         FROM jsonb_to_recordset($3::jsonb) AS wanted(source_id text,scope text)
         JOIN clockgrove.cognitive_search item ON item.tenant_id=$1 AND item.source_id=wanted.source_id
           AND item.source_kind='source'
         JOIN clockgrove.conversation_sessions session
           ON session.tenant_id=$1 AND session.session_id=$2
          AND session.world_id=item.world_id AND session.timeline_id=item.timeline_id
         WHERE (wanted.scope='world' AND item.target_world)
            OR (wanted.scope='space' AND NOT item.target_world AND session.space_id=ANY(item.target_space_ids))`,
        [
          tenantId,
          sessionId,
          JSON.stringify(
            visible
              .filter((candidate) => candidate.kind === "source")
              .map((candidate) => ({ source_id: candidate.sourceId, scope: candidate.scope })),
          ),
        ],
      );
      const requestedEpisodeIds = visible
        .filter((candidate) => candidate.kind === "episode")
        .map((candidate) => candidate.sourceId);
      const accessibleEpisodes =
        requestedEpisodeIds.length === 0
          ? { rows: [] }
          : await this.client.query(
              "SELECT source_id FROM clockgrove.actor_memory_accessible_episodes($1,$2,$3::text[])",
              [tenantId, sessionId, requestedEpisodeIds],
            );
      const episodeIds = new Set((accessibleEpisodes.rows as Row[]).map((row) => row.source_id));
      const scoped = visible.filter(
        (candidate) =>
          (candidate.kind !== "episode" || episodeIds.has(candidate.sourceId)) &&
          (candidate.kind !== "source" ||
            (sourceScopes.rows as Row[]).some(
              (row) => row.source_id === candidate.sourceId && row.scope === candidate.scope,
            )),
      );
      await bound();
      const current = await this.memories(tenantId, sessionId, scoped);
      const live: MemoryCandidate[] = [];
      for (const candidate of scoped) {
        const text = current.get(memoryKey(candidate));
        // The keyed read binds an episode to its indexed hash; its text is the recalled rendering.
        if (
          text !== undefined &&
          (candidate.kind !== "source" ||
            (await sha256Hex(new TextEncoder().encode(text))) === candidate.sourceHash)
        )
          live.push({
            ...candidate,
            tokens: estimateTokens(text),
            indexVersion: RETRIEVAL_INDEX_VERSION,
          });
      }
      const result: RetrievalPage = {
        candidates: live,
        texts: new Map(
          admit(live).flatMap((candidate) => {
            const text = current.get(memoryKey(candidate));
            return text === undefined ? [] : [[memoryKey(candidate), text] as const];
          }),
        ),
        indexVersion: RETRIEVAL_INDEX_VERSION,
        ...(end >= candidates.length
          ? {}
          : {
              nextCursor: await encodeRetrievalCursor(
                { binding, candidates, offset: end },
                page.signingKey,
              ),
            }),
      };
      completed = true;
      return result;
    } catch {
      return "unavailable";
    } finally {
      if (!completed) await this.client.query("ROLLBACK TO SAVEPOINT retrieval_page");
      await this.client.query("RELEASE SAVEPOINT retrieval_page");
      await this.client.query("SELECT set_config('statement_timeout', $1, true)", [
        String((previousTimeout.rows[0] as Row).statement_timeout),
      ]);
    }
  }

  /**
   * The cited memories' texts in one read, keyed by `memoryKey`: each by its key within the
   * session's scope (`actor_memory_scope`, the turn's own), as RLS admits it. A hidden one is absent.
   * An episode with a cut rendering reads as the one its recorded cost names, else as the whole.
   */
  async memories(
    tenantId: string,
    sessionId: string,
    cited: readonly MemoryCandidate[],
    historical = false,
  ): Promise<ReadonlyMap<string, string>> {
    return (await this.memoryTexts(tenantId, sessionId, cited, historical)).texts;
  }

  /** A historical policy comparison must apply selectors to the same index as live retrieval. */
  async memoryTexts(
    tenantId: string,
    sessionId: string,
    cited: readonly MemoryCandidate[],
    historical: boolean,
  ) {
    const indexed = new Map<string, string>();
    const costs = new Map(cited.map((memory) => [memoryKey(memory), memory.tokens]));
    const renderings = await this.memoryRenderings(tenantId, sessionId, cited, historical, indexed);
    const texts = new Map(
      [...renderings].map(([key, texts]) => [
        key,
        texts.find((text) => estimateTokens(text) === costs.get(key)) ?? texts[0],
      ]),
    );
    return { texts, indexed };
  }

  /**
   * How the session's actor knows each cited memory, by `memoryKey`, under the scope its texts are
   * read in (`docs/protocols/answer-grounding.md`). One whose records do not say is absent, and what
   * `disclosure` withholds is no ground it names.
   */
  async howKnown(
    tenantId: string,
    sessionId: string,
    cited: readonly MemoryCandidate[],
    historical = false,
    disclosure?: ActorDisclosure,
    material?: GuestMaterial,
  ): Promise<ReadonlyMap<string, MemorySource>> {
    const ofKind = (kind: MemoryCandidate["kind"]) =>
      cited.filter((memory) => memory.kind === kind);
    const [beliefs, episodes] = [ofKind("belief"), ofKind("episode")];
    type Ground = KnownFrom &
      Pick<MemorySource, "recallOnly" | "ownAnswer" | "doerId"> & {
        transfer?: {
          action: NonNullable<MemorySource["transfer"]>["action"];
          thingId: string;
          spaceId: string;
        };
      };
    const known = new Map<string, Ground | undefined>();
    if (beliefs.length > 0) {
      const read = (wanted: readonly { readonly beliefId: string; readonly revision: number }[]) =>
        this.beliefGrounds(tenantId, sessionId, wanted, historical, disclosure, material);
      const held = await read(
        beliefs.map(({ sourceId, revision }) => ({ beliefId: sourceId, revision })),
      );
      const named = new Map(
        [...held.values()].flatMap(({ belief }) =>
          (belief.guess?.from ?? []).map((one) => [`${one.beliefId}@${one.revision}`, one]),
        ),
      );
      // A guess is no ground for another, so what these came from is read once.
      const cameFrom = named.size === 0 ? held : await read([...named.values()]);
      const labels =
        named.size || [...held.values()].some(({ belief }) => belief.deed?.source === "trace")
          ? material
            ? recallNames(material.policy)
            : await this.recallLabels(tenantId, sessionId)
          : undefined;
      const nameOf = (id: string) => labels?.get(id) ?? id;
      for (const [key, { belief, cause }] of held) {
        const from = (belief.guess?.from ?? []).flatMap(({ beliefId, revision }) => {
          const ground = cameFrom.get(`${beliefId}@${revision}`);
          return ground === undefined ||
            (disclosure !== undefined &&
              withholdingRule(disclosure, "belief", memorySearchText("belief", ground.belief)) !==
                undefined)
            ? []
            : [
                guessGround(
                  ground.belief,
                  beliefHow(ground.belief, ground.cause, [], nameOf),
                  nameOf,
                ),
              ];
        });
        const ground = beliefHow(belief, cause, from, nameOf);
        const { deed, proposition } = belief;
        const received =
          (proposition.relation === "gave" || proposition.relation === "returned") &&
          belief.status === "active" &&
          deed?.source === "seen" &&
          !deed.details &&
          !deed.part &&
          deed.ownerId === belief.provenance.ownerActorId &&
          deed.thingId &&
          deed.placeId
            ? { action: "received" as const, thingId: deed.thingId, spaceId: deed.placeId }
            : undefined;
        known.set(
          `belief:${key}`,
          ground && {
            ...ground,
            ...(deed?.doer?.personId && { doerId: deed.doer.personId }),
            ...(received && { transfer: received }),
          },
        );
      }
    }
    if (episodes.length > 0) {
      const found = material
        ? {
            rows: material.facts.flatMap((row) =>
              row.recall && episodes.some((item) => item.sourceId === row.source_id)
                ? [row.recall]
                : [],
            ),
          }
        : await this.client.query(
            "SELECT * FROM clockgrove.actor_memory_recall($1,$2,$3::text[],$4)",
            [tenantId, sessionId, episodes.map(({ sourceId }) => sourceId), historical],
          );
      for (const row of found.rows as RecallRow[]) {
        const how = recalledEpisodeHow(row);
        const ownAnswer =
          row.source_event_type === "VisitorSpeech" &&
          typeof row.actor_id === "string" &&
          row.source !== null &&
          typeof row.source === "object" &&
          "speakerActorId" in row.source &&
          row.source.speakerActorId === row.actor_id;
        const perception = row.perception as PerceptionRecordedPayload | null;
        const seen = perception?.perceived;
        const cue = seen?.sound;
        const action =
          row.source_event_type === "resident.took"
            ? "found"
            : row.source_event_type === "resident.dropped"
              ? "left"
              : row.source_event_type === "resident.gave"
                ? "gave away"
                : undefined;
        const transfer =
          action &&
          perception?.detailLevel === "full" &&
          seen?.actorId === row.actor_id &&
          seen?.targetId
            ? ({ action, thingId: seen.targetId, spaceId: seen.spaceId } as const)
            : undefined;
        known.set(
          `episode:${row.source_id}@1`,
          how && {
            how,
            ...(ownAnswer && { recallOnly: true, ownAnswer: true }),
            ...(transfer && { transfer }),
            ...(how.way === "heard" &&
              cue && { memory: { witness: String(row.actor_id), ...cue } }),
          },
        );
      }
    }
    const tellers = [...known.values()].flatMap((from) =>
      from === undefined ? [] : tellersOf([from.how, ...(from.parts ?? []).map(({ how }) => how)]),
    );
    const transfers = [...known.values()].flatMap((item) =>
      item?.transfer ? [item.transfer.thingId, item.transfer.spaceId] : [],
    );
    const labels = material
      ? guestNames(material, tellers, transfers)
      : await this.packNames(
          tenantId,
          sessionId,
          [...new Set([...tellers, ...transfers])],
          tellers,
        );
    const names =
      labels && tellers.length
        ? Object.fromEntries(
            tellers.filter((id) => Object.hasOwn(labels, id)).map((id) => [id, labels[id]!]),
          )
        : undefined;
    return new Map(
      cited.flatMap((memory) => {
        const { kind, sourceId: id, revision } = memory;
        const from: Ground | undefined =
          kind === "source"
            ? { how: { way: "told", tellerId: id } }
            : known.get(`${kind}:${id}@${revision}`);
        if (!from) return [];
        const { transfer, ...ground } = from;
        const thing =
          transfer && labels && Object.hasOwn(labels, transfer.thingId) && labels[transfer.thingId];
        const place =
          transfer && labels && Object.hasOwn(labels, transfer.spaceId) && labels[transfer.spaceId];
        return [
          [
            memoryKey(memory),
            {
              ...ground,
              ...(names !== undefined && { names }),
              ...(transfer &&
                thing &&
                place && { transfer: { action: transfer.action, thing, place } }),
              record: { kind, id, revision },
            },
          ] as const,
        ];
      }),
    );
  }

  private async sessionScope(tenantId: string, sessionId: string) {
    const { rows } = await this.client.query(
      `SELECT tenant_id AS "tenantId",world_id AS "worldId",timeline_id AS "timelineId",
              space_id AS "spaceId"
         FROM clockgrove.conversation_sessions WHERE tenant_id=$1 AND session_id=$2`,
      [tenantId, sessionId],
    );
    return rows[0] as Parameters<QueryEmbedding>[4];
  }

  private async quietFor(
    { scope, sessionId }: TurnFiber,
    nodes?: readonly unknown[],
  ): Promise<ReadonlySet<string>> {
    if (nodes) return new Set(nodes.flatMap((node) => decodeCanonicalNode(node) as string[]));
    const { rows } = await this.client.query(
      `SELECT component->1 AS node
         FROM clockgrove.conversation_sessions s
         JOIN clockgrove.partition_state_rows entity USING (tenant_id,timeline_id,partition_id)
         CROSS JOIN LATERAL jsonb_array_elements(entity.value->1) component
        WHERE s.tenant_id=$1 AND s.session_id=$2 AND entity.collection='thing'
          AND entity.row_key=s.actor_id AND component->>0='quietFor'`,
      [scope.tenantId, sessionId],
    );
    return new Set((rows as Row[]).flatMap(({ node }) => decodeCanonicalNode(node) as string[]));
  }

  private async silentMemories(
    { scope: { tenantId }, sessionId }: TurnFiber,
    entries: readonly MemoryCandidate[],
    quiet: ReadonlySet<string>,
  ) {
    const wanted = entries.flatMap((item) =>
      item.kind === "belief" ? [{ beliefId: item.sourceId, revision: item.revision }] : [],
    );
    const episodes = entries.filter((item) => item.kind === "episode");
    if (episodes.length) {
      const { rows } = await this.client.query(
        `SELECT belief_id AS "beliefId", revision
           FROM clockgrove.actor_handling_beliefs($1,$2,$3::text[])`,
        [tenantId, sessionId, episodes.map((item) => item.sourceId)],
      );
      wanted.push(...(rows as typeof wanted));
    }
    const silent = new Set<string>();
    if (!wanted.length) return silent;
    const { rows } = await this.client.query(
      `SELECT source_id, belief->>'episodeId' AS episode_id
         FROM clockgrove.actor_memory_grounds($1,$2,$3::text[],$4::integer[])
        WHERE belief#>>'{deed,doer,personId}' = ANY($5::text[]) OR belief#>>'{plan,tellerId}' = ANY($5::text[])`,
      [
        tenantId,
        sessionId,
        wanted.map((item) => item.beliefId),
        wanted.map((item) => item.revision),
        [...quiet],
      ],
    );
    for (const row of rows as { source_id: string; episode_id: string }[]) {
      silent.add(row.source_id);
      silent.add(row.episode_id);
    }
    return silent;
  }

  /** Apply the live episode selectors without adding event IDs to recalled words. */
  async episodeRules(
    tenantId: string,
    sessionId: string,
    ids: readonly string[],
    historical: boolean,
    disclosure?: ActorDisclosure,
  ): Promise<ReadonlyMap<string, string>> {
    if (!ids.length || !disclosure?.withhold.length) return new Map();
    const result = await this.client.query(
      "SELECT * FROM clockgrove.actor_episode_rules($1,$2,$3::text[],$4,$5::jsonb)",
      [tenantId, sessionId, ids, historical, JSON.stringify(disclosure.withhold)],
    );
    return new Map(
      (result.rows as Row[]).map((row) => [String(row.source_id), String(row.rule_id)]),
    );
  }

  /**
   * The newest revision its evidence made of each belief revision asked for, by ID and revision, with
   * the episode that caused it unless `disclosure` withholds that.
   */
  private async beliefGrounds(
    tenantId: string,
    sessionId: string,
    wanted: readonly { readonly beliefId: string; readonly revision: number }[],
    historical: boolean,
    disclosure: ActorDisclosure | undefined,
    material?: GuestMaterial,
  ): Promise<
    ReadonlyMap<
      string,
      { readonly belief: BeliefRevisedPayload; readonly cause: BeliefGround | undefined }
    >
  > {
    const found = material
      ? {
          rows: material.grounds.filter((row) =>
            wanted.some(
              (item) => item.beliefId === row.source_id && item.revision === row.revision,
            ),
          ),
        }
      : await this.client.query(
          "SELECT * FROM clockgrove.actor_memory_grounds($1,$2,$3::text[],$4::integer[],$5)",
          [
            tenantId,
            sessionId,
            wanted.map(({ beliefId }) => beliefId),
            wanted.map(({ revision }) => revision),
            historical,
          ],
        );
    const rows = found.rows as (Row & {
      grounds: { episode: BeliefGround["episode"]; perception: unknown }[];
    })[];
    const withheld = await this.episodeRules(
      tenantId,
      sessionId,
      rows.flatMap((row) => row.grounds.map(({ episode }) => episode.episodeId)),
      historical,
      disclosure,
    );
    return new Map(
      rows.map((row) => {
        const cause = row.grounds.find(
          ({ episode }) =>
            !withheld.has(episode.episodeId) &&
            (disclosure === undefined ||
              withholdingRule(disclosure, "episode", memorySearchText("episode", episode)) ===
                undefined),
        );
        return [
          `${row.source_id}@${row.revision}`,
          {
            belief: row.belief as BeliefRevisedPayload,
            cause: cause && {
              episode: cause.episode,
              ...(cause.perception === null
                ? {}
                : { perception: cause.perception as NonNullable<BeliefGround["perception"]> }),
            },
          },
        ];
      }),
    );
  }

  /** Belief-only reads have no episode from which to read the pack's visible labels. */
  private async recallLabels(tenantId: string, sessionId: string) {
    const result = await this.client.query(
      `SELECT decoded.policy
           FROM clockgrove.conversation_sessions AS session
           JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
           JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
           CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS policy) AS decoded
          WHERE session.tenant_id=$1 AND session.session_id=$2 AND resource.resource_kind='policies'
            AND decoded.policy->>'type'='clockgrove.visitor-policy'`,
      [tenantId, sessionId],
    );
    return recallNames((result.rows[0] as Row | undefined)?.policy);
  }

  /** What the world's pack calls those of `ids` it declares. */
  private async packNames(
    tenantId: string,
    sessionId: string,
    ids: readonly string[],
    tellers: readonly string[],
  ): Promise<Readonly<Record<string, string>> | undefined> {
    if (ids.length === 0) return undefined;
    const found = await this.client.query(
      `SELECT entity ->> 'id' AS id, entity ->> 'name' AS name
         FROM clockgrove.conversation_sessions AS session
         JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
         JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
         CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS policy) AS decoded
         CROSS JOIN LATERAL jsonb_array_elements((decoded.policy -> 'entities') || coalesce(decoded.policy -> 'spaces','[]'::jsonb)) AS entity
        WHERE session.tenant_id = $1 AND session.session_id = $2 AND resource.resource_kind = 'policies'
          AND decoded.policy ->> 'type' = 'clockgrove.visitor-policy' AND entity ->> 'id' = ANY($3::text[])
          AND entity ->> 'name' IS NOT NULL
          AND (entity ->> 'id' = ANY($4::text[]) OR NOT (entity ? 'group' OR entity ? 'discoverBy'))
        ORDER BY 1`,
      [tenantId, sessionId, ids, tellers],
    );
    const rows = found.rows as Row[];
    return rows.length === 0
      ? undefined
      : Object.fromEntries(rows.map(({ id, name }) => [String(id), String(name)]));
  }

  /** Each cited memory's text; an episode quoting overlong brought words also has a cut one after it. */
  private async memoryRenderings(
    tenantId: string,
    sessionId: string,
    cited: readonly MemoryCandidate[],
    historical = false,
    indexed?: Map<string, string>,
  ): Promise<ReadonlyMap<string, readonly [string, ...string[]]>> {
    if (cited.length === 0) return new Map();
    const found = await this.client.query(
      `WITH matched AS MATERIALIZED (
         SELECT item.event_id, item.source_kind, item.source_id, item.revision, item.content, NULL::integer AS chunk_ordinal
         FROM clockgrove.actor_memory_scope($1, $2, $7) AS scope
         JOIN clockgrove.cognitive_search AS item
           ON item.tenant_id = $1 AND item.world_id = scope.world_id
          AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
          AND item.actor_sequence <= scope.through_sequence
         JOIN unnest($3::text[], $4::text[], $5::integer[], $8::text[]) AS wanted (source_kind, source_id, revision, source_hash)
           ON wanted.source_kind = item.source_kind AND wanted.source_id = item.source_id
          AND wanted.revision = item.revision AND item.source_hash = wanted.source_hash
         UNION ALL
         SELECT item.event_id,item.source_kind,item.source_id,item.revision,item.content,item.chunk_ordinal
         FROM clockgrove.conversation_sessions session
         JOIN clockgrove.cognitive_search item
           ON item.tenant_id=$1 AND item.world_id=session.world_id AND item.timeline_id=session.timeline_id
         JOIN unnest($3::text[], $4::text[], $5::integer[], $6::integer[], $8::text[]) wanted(source_kind,source_id,revision,ordinal,source_hash)
           ON wanted.source_kind='source' AND item.source_kind='source'
          AND wanted.source_id=item.source_id AND wanted.revision=item.revision AND wanted.ordinal=item.chunk_ordinal
          AND item.source_hash=wanted.source_hash
         WHERE session.tenant_id=$1 AND session.session_id=$2
           AND EXISTS (SELECT 1 FROM clockgrove.actor_memory_scope($1,$2,$7))
           AND item.privacy_class IN ('public_scene','conversation','private_cognition')
           AND clockgrove.runtime_conversation_participant($1,$2)
           AND (item.target_world OR session.space_id=ANY(item.target_space_ids))
           AND clockgrove.ingestion_source_search_readable($1,session.world_id,session.timeline_id,item.source_id,item.privacy_class,session.space_id))
         SELECT matched.*, f.facts, f.recall FROM matched
         LEFT JOIN clockgrove.actor_memory_facts($1,$2,ARRAY(SELECT event_id FROM matched WHERE source_kind <> 'source'),$7) f USING(event_id)`,
      [
        tenantId,
        sessionId,
        cited.map((memory) => memory.kind),
        cited.map((memory) => memory.sourceId),
        cited.map((memory) => memory.revision),
        cited.map((memory) => memory.chunkOrdinal ?? null),
        historical,
        cited.map((memory) => memory.sourceHash),
      ],
    );
    const rows = found.rows as (Row & { recall: RecallRow | null })[];
    const policy = rows.find((row) => row.recall)?.recall?.policy;
    const names =
      policy === undefined && rows.some((row) => row.source_kind !== "source")
        ? await this.recallLabels(tenantId, sessionId)
        : recallNames(policy);
    return this.renderRows(rows, names, indexed);
  }

  private renderRows(
    material: Row[],
    names: ReadonlyMap<string, string>,
    indexed?: Map<string, string>,
  ) {
    const rows = material as (Row & { recall: RecallRow | null })[];
    const result = new Map<string, readonly [string, ...string[]]>();
    for (const row of rows) {
      const key = memoryKey({
        kind: row.source_kind as MemoryCandidate["kind"],
        sourceId: String(row.source_id),
        revision: Number(row.revision),
        ...(row.chunk_ordinal == null ? {} : { chunkOrdinal: Number(row.chunk_ordinal) }),
      });
      indexed?.set(key, String(row.content));
      if (row.source_kind === "source") result.set(key, [String(row.content)]);
      else if (row.source_kind === "belief") {
        if (row.facts) {
          const belief = row.facts as BeliefFacts;
          const labels = visitorNames(belief);
          result.set(key, [recalledBeliefText(belief, names, labels)]);
        }
      } else {
        const { recall } = row;
        const facts = row.facts as (EpisodeFacts & { type: string }) | null;
        // An archival read can still see the recorded facts of a faded episode, never its words.
        if (!recall) {
          if (facts) {
            const labels = visitorNames(facts);
            result.set(key, [
              episodeWords(
                facts.type,
                facts,
                (id) => names.get(id) ?? labels.get(id) ?? guestLabel(id) ?? id,
              ),
            ]);
          }
          continue;
        }
        const whole = recalledEpisodeText(recall, facts ?? undefined);
        const cut =
          recall.source_event_type === "visitor.media"
            ? recalledEpisodeText(recall, facts ?? undefined, true)
            : whole;
        result.set(key, whole === cut ? [whole] : [whole, cut]);
      }
    }
    return result;
  }

  /** One version's text, as RLS admits it to the caller; undefined when it is not visible. */
  async content(
    tenantId: string,
    documentId: string,
    version: number,
  ): Promise<string | undefined> {
    const found = await this.client.query(
      `SELECT content FROM clockgrove.actor_document_versions
        WHERE tenant_id = $1 AND document_id = $2 AND version = $3`,
      [tenantId, documentId, version],
    );
    const row = found.rows[0] as Row | undefined;
    return row === undefined ? undefined : String(row.content);
  }

  /** A document's version (its head when none is named) with its provenance. */
  async read(
    authorization: RuntimeAuthorizationContext,
    scope: BrowserScope,
    actorId: string,
    path: string,
    version?: number,
  ): Promise<DocumentVersionView | undefined> {
    return withClientTransaction(this.client, { authorization }, () =>
      this.withDocumentTimeline(scope.timelineId, async () => {
        const found = await this.client.query(
          `SELECT document.document_id, document.path, document.kind, document.write_class,
                document.actor_id, version.version, version.state, version.source_hash,
                version.byte_length, version.content, version.change_set_id,
                change.proposer, change.principal_id, change.run_id,
                to_char(version.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                  AS created_at
           FROM (
             SELECT * FROM clockgrove.timeline_document_heads($1,$2,$3)
             UNION
             SELECT candidate.document_id,candidate.version
               FROM clockgrove.conversation_sessions session
               CROSS JOIN LATERAL clockgrove.actor_context_candidates($1,session.session_id) candidate
              WHERE session.tenant_id=$1 AND session.world_id=$2 AND session.timeline_id=$3
                AND session.actor_id=$4 AND clockgrove.runtime_conversation_participant($1,session.session_id)
           ) head
           JOIN clockgrove.actor_documents AS document ON document.tenant_id=$1 AND document.document_id=head.document_id
           JOIN clockgrove.actor_document_versions AS version
             ON version.tenant_id = document.tenant_id AND version.document_id = document.document_id
            AND version.version = coalesce($6::integer, head.version) AND version.version <= head.version
           JOIN clockgrove.document_change_sets AS change
             ON change.tenant_id = version.tenant_id AND change.change_set_id = version.change_set_id
          WHERE document.actor_id = $4 AND document.path = $5`,
          [scope.tenantId, scope.worldId, scope.timelineId, actorId, path, version ?? null],
        );
        const row = found.rows[0] as Row | undefined;
        if (row === undefined) return undefined;
        return {
          documentId: String(row.document_id),
          path: String(row.path),
          version: Number(row.version),
          state: row.state as "active" | "archived",
          sourceHash: String(row.source_hash),
          actorId: String(row.actor_id),
          kind: row.kind as DocumentVersionView["kind"],
          writeClass: row.write_class as DocumentVersionView["writeClass"],
          byteLength: Number(row.byte_length),
          content: String(row.content),
          changeSetId: String(row.change_set_id),
          proposer: row.proposer as "operator" | "model",
          principalId: String(row.principal_id),
          runId: row.run_id === null ? null : String(row.run_id),
          createdAt: String(row.created_at),
          retention: DOCUMENT_RETENTION,
        };
      }),
    );
  }

  private async withDocumentTimeline<T>(timelineId: string, read: () => Promise<T>): Promise<T> {
    const previous = await this.client.query(
      "SELECT current_setting('clockgrove.document_timeline',true) AS timeline",
    );
    await this.client.query("SELECT set_config('clockgrove.document_timeline',$1,true)", [
      timelineId,
    ]);
    try {
      return await read();
    } finally {
      await this.client.query("SELECT set_config('clockgrove.document_timeline',$1,true)", [
        (previous.rows[0] as Row).timeline ?? "",
      ]);
    }
  }

  private async write(
    change: DocumentChange,
    summary?: SummaryEvidence,
  ): Promise<readonly DocumentVersionRef[]> {
    if (change.operations.length > MAX_CHANGE_SET_OPERATIONS)
      throw new Refusal("change_set_too_large", null);
    const proposer =
      change.proposer.kind === "model"
        ? {
            kind: "model" as const,
            sessionId: change.proposer.sessionId,
            ...(change.proposer.skill === undefined ? {} : { skill: change.proposer.skill }),
          }
        : { kind: "operator" as const };
    const paths = new Set<string>();
    change.operations.forEach((operation, index) => {
      const code = summary === undefined ? operationRefusal(operation, proposer) : undefined;
      if (code !== undefined) throw new Refusal(code, index + 1);
      // Each document changes at most once a change set, so every expected version is the head's.
      if (paths.has(operation.path)) throw new Refusal("version_conflict", index + 1);
      paths.add(operation.path);
    });
    await this.record(change, "committed");
    const written: DocumentVersionRef[] = [];
    for (const [index, operation] of change.operations.entries()) {
      try {
        written.push(await this.operate(change, operation, index + 1, summary));
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === "string" && GUARD_CODES[code] !== undefined)
          throw new Refusal(GUARD_CODES[code], index + 1);
        throw error;
      }
    }
    return written;
  }

  private async operate(
    change: DocumentChange,
    operation: DocumentOperation,
    position: number,
    summary?: SummaryEvidence,
  ): Promise<DocumentVersionRef> {
    const target = resolveDocumentPath(operation.path);
    if (target === undefined) throw new Refusal("document_path_invalid", position);
    // No row lock: the version guard (0037) locks the head and refuses a concurrent writer's stale
    // version as CG024, a version conflict.
    const found = await this.client.query(
      `SELECT document_id, state, current_version FROM clockgrove.actor_documents
        WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND actor_id = $4 AND path = $5`,
      [change.tenantId, change.worldId, change.timelineId, change.actorId, operation.path],
    );
    const existing = found.rows[0] as Row | undefined;
    let documentId: string;
    let next: number;
    let content: string;
    let state: "active" | "archived" = "active";
    if (operation.op === "create") {
      if (existing !== undefined) throw new Refusal("document_exists", position);
      // The server reserves pack-goals change IDs at ingress. A freshly provisioned copy of this
      // authored goal has identical document citations; all ordinary creates keep generated UUIDs.
      const id =
        change.proposer.kind === "operator" &&
        target.path === "goals.md" &&
        change.changeSetId.startsWith(PACK_GOALS_CHANGE_PREFIX)
          ? uuidV5(`urn:clockgrove:${change.changeSetId}`, uuidV5.URL)
          : crypto.randomUUID();
      documentId = `document-${id}`;
      const created = await this.client.query(
        `INSERT INTO clockgrove.actor_documents (
           tenant_id, document_id, world_id, timeline_id, actor_id, path, kind, write_class,
           session_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, world_id, timeline_id, actor_id, path) DO NOTHING
         RETURNING document_id`,
        [
          change.tenantId,
          documentId,
          change.worldId,
          change.timelineId,
          change.actorId,
          target.path,
          target.kind,
          target.writeClass,
          target.sessionId,
        ],
      );
      if (created.rows.length === 0) throw new Refusal("document_exists", position);
      next = 1;
      content = operation.content;
    } else {
      if (existing === undefined) throw new Refusal("document_not_found", position);
      if (existing.state === "archived") throw new Refusal("document_archived", position);
      const current = Number(existing.current_version);
      if (current !== operation.expectedVersion) throw new Refusal("version_conflict", position);
      if (
        current >=
        (target.kind === "field-guide" ? MAX_FIELD_GUIDE_VERSIONS : MAX_DOCUMENT_VERSIONS)
      )
        throw new Refusal("version_limit_reached", position);
      documentId = String(existing.document_id);
      next = current + 1;
      if (operation.op === "patch") content = operation.content;
      else {
        // Archiving keeps the text: the archived version is the last one's content.
        content = (await this.content(change.tenantId, documentId, current)) ?? "";
        state = "archived";
      }
    }
    const inserted = await this.client.query(
      `INSERT INTO clockgrove.actor_document_versions (
         tenant_id, document_id, version, world_id, timeline_id, actor_id, session_id, state,
         content, byte_length, source_hash, change_set_id, summary_evidence
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text, octet_length($9::text),
                 encode(sha256(convert_to($9::text, 'UTF8')), 'hex'), $10, $11::jsonb)
       RETURNING source_hash`,
      [
        change.tenantId,
        documentId,
        next,
        change.worldId,
        change.timelineId,
        change.actorId,
        target.sessionId,
        state,
        content,
        change.changeSetId,
        summary === undefined ? null : JSON.stringify(summary),
      ],
    );
    return {
      documentId,
      path: target.path,
      version: next,
      state,
      sourceHash: String((inserted.rows[0] as Row).source_hash),
    };
  }

  private async record(
    change: DocumentChange,
    status: "committed" | "refused",
    refusal?: Refusal,
  ): Promise<void> {
    const model = change.proposer.kind === "model" ? change.proposer : undefined;
    try {
      await this.client.query(
        `INSERT INTO clockgrove.document_change_sets (
           tenant_id, change_set_id, world_id, timeline_id, actor_id, proposer, principal_id,
           persona_id, run_id, session_id, status, refusal_code, refused_operation,
           operation_count
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          change.tenantId,
          change.changeSetId,
          change.worldId,
          change.timelineId,
          change.actorId,
          change.proposer.kind,
          change.principalId,
          change.personaId,
          model?.runId ?? null,
          model?.sessionId ?? null,
          status,
          refusal?.code ?? null,
          refusal?.operation ?? null,
          change.operations.length,
        ],
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === "23505")
        throw new Refusal("change_set_reused", null);
      throw error;
    }
  }
}

function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof Refusal) return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && GUARD_CODES[code] !== undefined)
    return new Refusal(GUARD_CODES[code], null);
  return undefined;
}

const MANIFEST_COLUMNS = `run_id, session_id, actor_id, input_message_id, input_revision,
  token_budget, tokens_used, manifest_hash, entries`;

/** Context manifests (0037): one immutable row per run, written with its context step. */
export class PostgreSqlContextManifests {
  constructor(private readonly client: PostgreSqlClient) {}

  async record(
    run: {
      readonly tenantId: string;
      readonly worldId: string;
      readonly timelineId: string;
      readonly spaceId: string;
    },
    manifest: ContextManifest,
  ): Promise<void> {
    await this.client.query(
      `INSERT INTO clockgrove.context_manifests (
         tenant_id, run_id, session_id, world_id, timeline_id, space_id, actor_id, input_message_id,
         input_revision, token_budget, tokens_used, manifest_hash, entries
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)`,
      [
        run.tenantId,
        manifest.runId,
        manifest.sessionId,
        run.worldId,
        run.timelineId,
        run.spaceId,
        manifest.actorId,
        manifest.inputMessageId,
        manifest.inputRevision,
        manifest.tokenBudget,
        manifest.tokensUsed,
        manifest.manifestHash,
        JSON.stringify(manifest.entries),
      ],
    );
  }

  /** The manifest an entry names in the caller's scope, with whether the caller participates. */
  async find(
    scope: BrowserScope,
    entry: ContextInspectRequest["entry"],
  ): Promise<{ readonly manifest: ContextManifest; readonly participant: boolean } | undefined> {
    const [match, values] =
      "runId" in entry
        ? ["run_id = $5", [entry.runId]]
        : [
            `session_id = $5 AND run_id = (SELECT run_id FROM clockgrove.agent_runs
               WHERE tenant_id = $1 AND session_id = $5 AND turn = $6)`,
            [entry.sessionId, entry.turn],
          ];
    const found = await this.client.query(
      `SELECT ${MANIFEST_COLUMNS},
              clockgrove.runtime_conversation_participant(tenant_id, session_id) AS participant
         FROM clockgrove.context_manifests
        WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4 AND ${match}`,
      [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, ...values],
    );
    const row = found.rows[0] as Row | undefined;
    if (row === undefined) return undefined;
    return {
      participant: row.participant === true,
      manifest: {
        runId: String(row.run_id),
        sessionId: String(row.session_id),
        actorId: String(row.actor_id),
        inputMessageId: String(row.input_message_id),
        inputRevision: Number(row.input_revision),
        tokenBudget: Number(row.token_budget),
        tokensUsed: Number(row.tokens_used),
        manifestHash: String(row.manifest_hash),
        entries: row.entries as ContextManifestEntry[],
      },
    };
  }
}

// Match packNames: concealed objects may be named only when they are tellers.
function guestNames(
  { policy }: GuestMaterial,
  tellers: readonly string[],
  transfers: readonly string[],
) {
  const entries = [...(policy?.entities ?? []), ...(policy?.spaces ?? [])].flatMap((entity) => {
    const id = String(entity.id);
    return entity.name != null &&
      (tellers.includes(id) ||
        (transfers.includes(id) && !("group" in entity || "discoverBy" in entity)))
      ? [[id, String(entity.name)] as const]
      : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}
