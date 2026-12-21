import {
  admitRecallPick,
  type ConsolidationJobRecord,
  citedSummaryContent,
  type DocumentCandidate,
  type MemoryCandidate,
  markRecallPick,
  memoryKey,
  operationRefusal,
  RETRIEVAL_CANDIDATE_LIMIT,
  type RecallDecider,
  type RetrievalPage,
  type RetrievalPageRequest,
  type RuntimeAuthorizationContext,
  recallMenu,
  type SkillValidationContext,
  tokensOfBytes,
} from "@clockgrove/application";
import {
  type ActorDisclosure,
  type BrowserScope,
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
  MAX_CHANGE_SET_OPERATIONS,
  MAX_DOCUMENT_VERSIONS,
  MAX_FIELD_GUIDE_VERSIONS,
  PACK_GOALS_CHANGE_PREFIX,
  resolveDocumentPath,
  type SummaryEvidence,
  type SummaryProposal,
  withholdingRule,
} from "@clockgrove/contracts";
import { v5 as uuidV5 } from "uuid";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { WORLD_COMMAND_TIMEOUTS } from "./postgres-world-command.js";
import { sha256Hex } from "./r2-bucket.js";

import {
  decodeRetrievalCursor,
  encodeRetrievalCursor,
  RETRIEVAL_INDEX_VERSION,
} from "./retrieval-cursor.js";

type Row = Record<string, unknown>;
/** `clockgrove.visitor-policy` (`@clockgrove/world-pack-sdk`, not a dependency here). */
const VISITOR_POLICY_TYPE = "clockgrove.visitor-policy";
type RankedMemoryCandidate = MemoryCandidate & { readonly semantic?: string };

/** A turn's recall decision (issue 1753): asked only when memories found by meaning overflow. */
export interface RecallHook {
  overflows(candidates: readonly MemoryCandidate[]): boolean;
  readonly decider: RecallDecider | undefined;
}

/** Runtime composition owns the embedding route and its cancellation signal. */
export type QueryEmbedding = (
  text: string,
  signal: AbortSignal,
  /** The principal whose turn asks (issue 270): its vendor safety identifier is derived from it. */
  principal?: { readonly tenantId: string; readonly principalId: string },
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
  private statementBound(): () => Promise<void> {
    const deadline = this.now() + WORLD_COMMAND_TIMEOUTS.statementTimeoutMs;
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
    const projected = await Promise.all(
      (guides.rows as Row[]).slice(0, Math.max(0, 256 - found.rows.length)).map(async (row) => ({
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
      ...(found.rows as Row[]).map((row) => ({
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

  /**
   * The turn's retrieved memories (issue 486, migration 0098): the session actor's own current
   * beliefs and `direct` episodes in the turn's scope that match the input, ranked, at most
   * `RETRIEVAL_CANDIDATE_LIMIT`. For a pack that declares disclosure, the scoped indexed text is
   * used to mark policy exclusions and discarded. `admit` sees only the candidates and their
   * decisions. The included texts are read by `memoryKey`. Both reads run in a savepoint under the
   * runtime's statement bound (`WORLD_COMMAND_TIMEOUTS.statementTimeoutMs` on the injected clock),
   * each statement getting the time left. A read that fails, or is cancelled at the deadline
   * (`57014`), answers `unavailable`, as does a caller with no membership in force in the world
   * (`memoryAccess`); the turn's own transaction goes on. Successful reads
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
    recall?: RecallHook,
  ): Promise<
    | {
        readonly candidates: readonly RankedMemoryCandidate[];
        readonly texts: ReadonlyMap<string, string>;
        readonly vectorUnavailable?: boolean;
        readonly recallDecision?: { readonly callId: string };
        readonly recallUnavailable?: true;
      }
    | "unavailable"
  > {
    signal.throwIfAborted();
    const scopes = (["actor", "space", "world"] as const).filter(
      (scope) =>
        disclosure?.retrievalScopes === undefined || disclosure.retrievalScopes.includes(scope),
    );
    if (scopes.length === 0) return { candidates: [], texts: new Map() };
    const bound = this.statementBound();
    const previousTimeout = await this.client.query("SHOW statement_timeout");
    let completed = false;
    await this.client.query("SAVEPOINT actor_memory_retrieval");
    try {
      await bound();
      const access = await this.memoryAccess(tenantId, sessionId);
      if (access === "unavailable") return access;
      if (access !== "readable") return { candidates: [], texts: new Map() };
      // Exact matches are resolved before, and independently of, the embedding route (issue 1753):
      // a turn with no route, a failed embed or a refused decision still admits them.
      const exactIds = await this.exactIds(tenantId, sessionId, query);
      // No embedding route reads as a failed embed, whatever the lexical search then finds.
      let vectorUnavailable = this.embedQuery === undefined;
      let embedding: Awaited<ReturnType<QueryEmbedding>> | undefined;
      if (this.embedQuery !== undefined) {
        try {
          embedding = await this.embedQuery(
            query,
            signal,
            principalId === undefined ? undefined : { tenantId, principalId },
          );
          signal.throwIfAborted();
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          vectorUnavailable = true;
        }
      }
      await bound();
      const vectorCandidates = (
        scope: string,
        embedding: Awaited<ReturnType<QueryEmbedding>> | undefined,
      ) =>
        this.client.query(
          "SELECT clockgrove.turn_vector_candidates($1,$2,$3,$4,$5,$6,$7::public.vector,$8::text[]) AS candidates",
          [
            tenantId,
            sessionId,
            scope,
            query,
            embedding?.alias ?? null,
            embedding?.version ?? null,
            embedding === undefined ? null : JSON.stringify(embedding.vector),
            exactIds,
          ],
        );
      const exactRows = async (): Promise<Row[]> => {
        await this.client.query("SAVEPOINT turn_exact_lookup");
        try {
          const found = (await vectorCandidates("actor", undefined)).rows[0] as Row;
          await this.client.query("RELEASE SAVEPOINT turn_exact_lookup");
          return (found.candidates as Row[]).filter((row) => row.exact === true);
        } catch {
          await this.client.query("ROLLBACK TO SAVEPOINT turn_exact_lookup");
          await this.client.query("RELEASE SAVEPOINT turn_exact_lookup");
          signal.throwIfAborted();
          return [];
        }
      };
      const ranked = async (embedding?: Awaited<ReturnType<QueryEmbedding>>) => {
        const rows: Row[] = [];
        for (const scope of scopes) {
          await bound();
          if (embedding !== undefined) {
            // The vector SQL returns its final order (exact, nearest, rank).
            rows.push(
              ...(((await vectorCandidates(scope, embedding)).rows[0] as Row).candidates as Row[]),
            );
            continue;
          }
          const cached = await this.client.query(
            "SELECT clockgrove.turn_retrieval_candidates($1,$2,$3,$4) AS candidates",
            [tenantId, sessionId, scope, query],
          );
          const scoped = (cached.rows[0] as Row).candidates as Row[];
          // Lexical rows are ranked here, the stable sort retaining the candidate SQL's identity order.
          scoped.sort(
            (a, b) =>
              Number(b.rank) - Number(a.rank) || Number(b.relationship) - Number(a.relationship),
          );
          // Exact matches come first, found without a route; a lexical match keeps its rank. A
          // failed exact lookup leaves today's lexical result.
          const exact = scope === "actor" && exactIds.length > 0 ? await exactRows() : [];
          const identity = (row: Row) =>
            JSON.stringify([row.source_kind, row.source_id, row.revision, row.chunk_ordinal]);
          const exactKeys = new Set(exact.map(identity));
          rows.push(
            ...[...exact, ...scoped.filter((row) => !exactKeys.has(identity(row)))].slice(
              0,
              RETRIEVAL_CANDIDATE_LIMIT,
            ),
          );
        }
        return rows;
      };
      let rows: Row[] | undefined;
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
      const byMeaning = rows !== undefined;
      rows ??= await ranked();
      const candidatesOf = (rows: readonly Row[]): RankedMemoryCandidate[] =>
        rows.map((row) => {
          const kind = row.source_kind as MemoryCandidate["kind"];
          const withheldBy =
            disclosure?.retrievalScopes !== undefined &&
            !disclosure.retrievalScopes.includes(row.scope as "actor" | "space" | "world")
              ? "scope_policy"
              : disclosure === undefined || kind === "source"
                ? undefined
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
            ...(row.exact === true ? { exact: true as const } : {}),
          };
        });
      let candidates = candidatesOf(rows);
      let outcome: { recallDecision?: { callId: string }; recallUnavailable?: true } = {};
      if (byMeaning && recall?.overflows(candidates)) {
        const menu = recallMenu(candidates);
        await bound();
        const menuTexts = await this.memories(
          tenantId,
          sessionId,
          menu.map(({ memory }) => memory),
        );
        let decided: { callId: string; chosen: ReadonlySet<string> } | undefined;
        try {
          const pick = await recall.decider?.pick({
            input: query,
            menu: menu.map(({ key, memory }) => ({
              key,
              text: menuTexts.get(memoryKey(memory)) ?? "",
            })),
          });
          if (pick?.status === "completed") {
            const chosen = admitRecallPick(menu, pick);
            if (chosen !== "refused") decided = { callId: pick.callId, chosen };
          }
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
        }
        signal.throwIfAborted();
        if (decided !== undefined) {
          candidates = markRecallPick(candidates, menu, decided.chosen) as RankedMemoryCandidate[];
          outcome = { recallDecision: { callId: decided.callId } };
        } else {
          // No decision: today's lexical search and rank-order budget.
          await bound();
          candidates = candidatesOf(await ranked());
          outcome = { recallUnavailable: true };
        }
      }
      await bound();
      const texts = await this.memories(tenantId, sessionId, admit(candidates));
      completed = true;
      return {
        candidates,
        texts,
        ...(vectorUnavailable ? { vectorUnavailable: true } : {}),
        ...outcome,
      };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      return "unavailable";
    } finally {
      if (!completed) await this.client.query("ROLLBACK TO SAVEPOINT actor_memory_retrieval");
      await this.client.query("RELEASE SAVEPOINT actor_memory_retrieval");
      await this.client.query("SELECT set_config('statement_timeout', $1, true)", [
        String((previousTimeout.rows[0] as Row).statement_timeout),
      ]);
    }
  }

  /**
   * The ids a message names exactly (issue 1753): its words, stripped of leading and trailing
   * punctuation, and the installed visitor policy's entities whose name is one of them, ignoring case.
   */
  private async exactIds(tenantId: string, sessionId: string, query: string): Promise<string[]> {
    const tokens = [
      ...new Set(
        query
          .split(/\s+/u)
          .map((word) => word.replace(/^\p{P}+|\p{P}+$/gu, ""))
          .filter((word) => word.length > 0),
      ),
    ];
    if (tokens.length === 0) return [];
    const found = await this.client.query(
      `SELECT DISTINCT entity.value->>'id' AS id
         FROM clockgrove.conversation_sessions AS session
         JOIN clockgrove_birth.pack_installations AS installation
           ON installation.tenant_id = session.tenant_id AND installation.world_id = session.world_id
         JOIN clockgrove_birth.pack_artifact_resources AS resource
           ON resource.tenant_id = installation.tenant_id AND resource.pack_id = installation.pack_id
          AND resource.pack_version = installation.pack_version
         CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS policy) AS decoded
         CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(decoded.policy -> 'entities')
           WHEN 'array' THEN decoded.policy -> 'entities' ELSE '[]'::jsonb END) AS entity
        WHERE session.tenant_id = $1 AND session.session_id = $2
          AND resource.resource_kind = 'policies' AND decoded.policy ->> 'type' = $3
          AND jsonb_typeof(entity.value -> 'id') = 'string'
          AND lower(entity.value ->> 'name') IN (SELECT lower(token) FROM unnest($4::text[]) AS token)`,
      [tenantId, sessionId, VISITOR_POLICY_TYPE, tokens],
    );
    return [...new Set([...tokens, ...(found.rows as Row[]).map((row) => String(row.id))])];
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
              (candidate) => candidate.scope === "actor" || authorized.sources === true,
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
        if (
          text !== undefined &&
          (await sha256Hex(new TextEncoder().encode(text))) === candidate.sourceHash
        )
          live.push({ ...candidate, indexVersion: RETRIEVAL_INDEX_VERSION });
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
   */
  async memories(
    tenantId: string,
    sessionId: string,
    cited: readonly MemoryCandidate[],
    historical = false,
  ): Promise<ReadonlyMap<string, string>> {
    if (cited.length === 0) return new Map();
    const found = await this.client.query(
      `SELECT item.source_kind, item.source_id, item.revision, item.content, NULL::integer AS chunk_ordinal
         FROM clockgrove.actor_memory_scope($1, $2, $7) AS scope
         JOIN clockgrove.cognitive_search AS item
           ON item.tenant_id = $1 AND item.world_id = scope.world_id
          AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
          AND item.actor_sequence <= scope.through_sequence
         JOIN unnest($3::text[], $4::text[], $5::integer[]) AS wanted (source_kind, source_id, revision)
           ON wanted.source_kind = item.source_kind AND wanted.source_id = item.source_id
          AND wanted.revision = item.revision
         UNION ALL
         SELECT item.source_kind,item.source_id,item.revision,item.content,item.chunk_ordinal
         FROM clockgrove.conversation_sessions session
         JOIN clockgrove.cognitive_search item
           ON item.tenant_id=$1 AND item.world_id=session.world_id AND item.timeline_id=session.timeline_id
         JOIN unnest($3::text[], $4::text[], $5::integer[], $6::integer[]) wanted(source_kind,source_id,revision,ordinal)
           ON wanted.source_kind='source' AND item.source_kind='source'
          AND wanted.source_id=item.source_id AND wanted.revision=item.revision AND wanted.ordinal=item.chunk_ordinal
         WHERE session.tenant_id=$1 AND session.session_id=$2
           AND EXISTS (SELECT 1 FROM clockgrove.actor_memory_scope($1,$2,$7))
           AND item.privacy_class IN ('public_scene','conversation','private_cognition')
           AND clockgrove.runtime_conversation_participant($1,$2)
           AND (item.target_world OR session.space_id=ANY(item.target_space_ids))
           AND clockgrove.ingestion_source_search_readable($1,session.world_id,session.timeline_id,item.source_id,item.privacy_class,session.space_id)`,
      [
        tenantId,
        sessionId,
        cited.map((memory) => memory.kind),
        cited.map((memory) => memory.sourceId),
        cited.map((memory) => memory.revision),
        cited.map((memory) => memory.chunkOrdinal ?? null),
        historical,
      ],
    );
    return new Map(
      (found.rows as Row[]).map((row) => [
        memoryKey({
          kind: row.source_kind as MemoryCandidate["kind"],
          sourceId: String(row.source_id),
          revision: Number(row.revision),
          ...(row.chunk_ordinal == null ? {} : { chunkOrdinal: Number(row.chunk_ordinal) }),
        }),
        String(row.content),
      ]),
    );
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
