import {
  canonicalBytes,
  compileSkillPolicy,
  encodeCanonicalNode,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import {
  type BrowserScope,
  type PolicyBeliefCitation,
  type PolicyBindingScope,
  type PolicyBindingState,
  type PolicyBindingView,
  type PolicyCompileRefusal,
  type PrincipalId,
  type SimTimeMs,
  skillListItems,
  skillSections,
} from "@clockgrove/contracts";
import { COGNITIVE_OVERLAY_CTE } from "./postgres-cognitive-overlay.js";
import { PolicyBindingNotFoundError } from "./postgres-policy-retirements.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { askingForGraph } from "./postgres-world-graph.js";

type Row = Readonly<Record<string, unknown>>;

/** Trusted internal adoption input; time and live capability grants are resolved by the runtime, never HTTP. */
export interface PolicyAdoption {
  readonly scope: PolicyBindingScope;
  readonly bindingId: string;
  readonly sourceDocumentId: string;
  readonly sourceVersion: number;
  readonly adoptedAt: SimTimeMs;
  readonly grantedCapabilities: readonly string[];
}

export type PolicyAdoptionResult =
  | Readonly<{ status: "adopted"; bindingId: string; artifactHash: string }>
  | Readonly<{
      status: "refused";
      code: PolicyCompileRefusal | "belief_unavailable" | "invalid_confidence" | "binding_reused";
    }>;

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`Malformed policy binding ${key}`);
  return value;
}

function integer(row: Row, key: string): number {
  const value = Number(row[key]);
  if (!Number.isSafeInteger(value)) throw new TypeError(`Malformed policy binding ${key}`);
  return value;
}

function citation(value: unknown): PolicyBeliefCitation {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Malformed policy belief citation");
  const row = value as Row;
  return {
    eventId: text(row, "eventId"),
    beliefId: text(row, "beliefId"),
    revision: integer(row, "revision"),
    confidence: integer(row, "confidence"),
  };
}

/** Confidence is the skill's decimal probability, represented as exact integer basis points. */
function confidenceOf(content: string): number | undefined {
  const value = skillSections(content).get("Confidence")?.join("\n").trim();
  if (value === undefined || !/^(?:0(?:\.[0-9]{1,4})?|1(?:\.0{1,4})?)$/u.test(value))
    return undefined;
  return Math.round(Number(value) * 10_000);
}

/** Immutable policy adoption and on-read validity; no staleness writer or evaluation side effects. */
export class PostgreSqlPolicyBindings {
  constructor(private readonly client: PostgreSqlClient) {}

  adopt(input: PolicyAdoption): Promise<PolicyAdoptionResult> {
    return this.write(input, false);
  }

  /** The world-system consolidation writer commits its job and governed binding atomically. */
  adoptInTransaction(input: PolicyAdoption): Promise<PolicyAdoptionResult> {
    return this.write(input, true);
  }

  private async write(
    input: PolicyAdoption,
    inJobTransaction: boolean,
  ): Promise<PolicyAdoptionResult> {
    const { scope } = input;
    if (typeof input.adoptedAt !== "bigint" || input.adoptedAt < 0n)
      throw new RangeError(
        "Policy adoption requires safe simulation time and a positive pack lifetime",
      );
    const authorization: RuntimeAuthorizationContext = {
      tenantId: scope.tenantId,
      principalId: `system:world:${scope.worldId}` as PrincipalId,
      privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
    };
    const adopt = async (): Promise<PolicyAdoptionResult> => {
      const values = [scope.tenantId, scope.worldId, scope.timelineId, scope.actorId];
      const resources = await this.client.query(
        `SELECT resource.content
           FROM clockgrove_birth.pack_installations installation
           JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
          WHERE installation.tenant_id=$1 AND installation.world_id=$2 AND resource.resource_kind='policies'`,
        [scope.tenantId, scope.worldId],
      );
      const policies = resources.rows.flatMap((item) => {
        const bytes = (item as Row).content;
        if (!(bytes instanceof Uint8Array)) throw new TypeError("Malformed installed policy bytes");
        const resource: unknown = JSON.parse(new TextDecoder().decode(bytes));
        return typeof resource === "object" &&
          resource !== null &&
          (resource as Row).type === "clockgrove.belief-policy"
          ? [resource as Row]
          : [];
      });
      const bindingLifetime = policies[0]?.bindingLifetime;
      if (
        policies.length !== 1 ||
        typeof bindingLifetime !== "number" ||
        !Number.isSafeInteger(bindingLifetime) ||
        bindingLifetime <= 0
      )
        return { status: "refused", code: "invalid_source" };

      const found = await this.client.query(
        `SELECT d.path, d.state, d.current_version, v.content, v.source_hash
           FROM clockgrove.actor_documents d
           JOIN clockgrove.actor_document_versions v
             ON (v.tenant_id, v.document_id, v.version) = (d.tenant_id, d.document_id, d.current_version)
          WHERE (d.tenant_id, d.world_id, d.timeline_id, d.actor_id) = ($1,$2,$3,$4)
            AND d.document_id = $5 AND d.kind = 'skill'
          FOR UPDATE OF d`,
        [...values, input.sourceDocumentId],
      );
      const prior = await this.client.query(
        `SELECT world_id, timeline_id, actor_id, artifact_hash, source_document_id, source_version, adopted_at, expires_at FROM clockgrove.actor_policy_bindings
          WHERE tenant_id = $1 AND binding_id = $2`,
        [scope.tenantId, input.bindingId],
      );
      const previous = prior.rows[0] as Row | undefined;
      if (previous) {
        if (
          previous.world_id === scope.worldId &&
          previous.timeline_id === scope.timelineId &&
          previous.actor_id === scope.actorId &&
          previous.source_document_id === input.sourceDocumentId &&
          integer(previous, "source_version") === input.sourceVersion &&
          BigInt(text(previous, "adopted_at")) === input.adoptedAt &&
          BigInt(text(previous, "expires_at")) === input.adoptedAt + BigInt(bindingLifetime)
        )
          return {
            status: "adopted",
            bindingId: input.bindingId,
            artifactHash: text(previous, "artifact_hash"),
          };
        return { status: "refused", code: "binding_reused" };
      }
      const row = found.rows[0] as Row | undefined;
      if (!row || integer(row, "current_version") !== input.sourceVersion || row.state !== "active")
        return { status: "refused", code: "invalid_source" };
      const source = {
        documentId: input.sourceDocumentId,
        path: text(row, "path"),
        version: input.sourceVersion,
        state: "active" as const,
        sourceHash: text(row, "source_hash"),
        content: text(row, "content"),
      };
      const compiled = compileSkillPolicy(source, input.grantedCapabilities);
      if (compiled.status === "refused") return compiled;
      if (compiled.artifact.decisionChoiceEventIds !== undefined) {
        const checked = await this.client.query(
          "SELECT clockgrove.policy_choice_citations_observed($1,$2,$3,$4::text[]) AS observed",
          [
            scope.worldId,
            scope.timelineId,
            scope.actorId,
            compiled.artifact.decisionChoiceEventIds,
          ],
        );
        if ((checked.rows[0] as Row).observed !== true)
          return { status: "refused", code: "invalid_source" };
      }
      const confidence = confidenceOf(source.content);
      if (confidence === undefined) return { status: "refused", code: "invalid_confidence" };
      const refs = new Set(
        compiled.artifact.inputs.flatMap((field) =>
          field.kind === "belief-confidence" ? [field.beliefRef.replace(/^learned:/u, "")] : [],
        ),
      );
      for (const item of skillListItems(skillSections(source.content).get("Evidence") ?? []))
        if (item.startsWith("belief:")) refs.add(item.slice("belief:".length));
      const citations: PolicyBeliefCitation[] = [];
      for (const ref of [...refs].sort()) {
        const match = /^(.*)@([1-9][0-9]*)$/u.exec(ref);
        if (!match) return { status: "refused", code: "belief_unavailable" };
        const belief = await this.client.query(
          `SELECT event_id, payload FROM clockgrove.cognitive_events
            WHERE (tenant_id, world_id, timeline_id, actor_id) = ($1,$2,$3,$4)
              AND event_type = 'BeliefRevised' AND schema_version = 2
              AND payload ->> 'beliefId' = $5 AND payload ->> 'revision' = $6
              AND payload ->> 'status' = 'active'`,
          [...values, match[1], match[2]],
        );
        const revision = belief.rows[0] as
          | { event_id: string; payload: { confidence: number } }
          | undefined;
        if (!revision) return { status: "refused", code: "belief_unavailable" };
        citations.push({
          eventId: revision.event_id,
          beliefId: match[1]!,
          revision: Number(match[2]),
          confidence: revision.payload.confidence,
        });
      }
      // One belief may occur in Evidence and inputs at the same revision; differing revisions are refused.
      if (new Set(citations.map((item) => item.beliefId)).size !== citations.length)
        return { status: "refused", code: "belief_unavailable" };
      await this.client.query(
        `INSERT INTO clockgrove.compiled_policy_artifacts (tenant_id, world_id, artifact_hash, artifact_bytes, principal_id)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, world_id, artifact_hash) DO NOTHING`,
        [
          scope.tenantId,
          scope.worldId,
          compiled.artifactHash,
          canonicalBytes(compiled.artifact),
          authorization.principalId,
        ],
      );
      await this.client.query(
        `INSERT INTO clockgrove.actor_policy_bindings
          (tenant_id,world_id,timeline_id,actor_id,binding_id,artifact_hash,source_document_id,source_version,
           source_hash,adoption_ordinal,belief_citations,confidence,validity_envelope,adopted_at,expires_at,principal_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
           (SELECT coalesce(max(adoption_ordinal),0)+1 FROM clockgrove.actor_policy_bindings
             WHERE (tenant_id,world_id,timeline_id,actor_id)=($1,$2,$3,$4) AND source_document_id=$7),
           $10::jsonb,$11,$12::jsonb,$13,$14,$15)`,
        [
          ...values,
          input.bindingId,
          compiled.artifactHash,
          input.sourceDocumentId,
          input.sourceVersion,
          source.sourceHash,
          JSON.stringify(citations),
          confidence,
          JSON.stringify(encodeCanonicalNode(compiled.artifact.inputs)),
          input.adoptedAt,
          input.adoptedAt + BigInt(bindingLifetime),
          authorization.principalId,
        ],
      );
      return { status: "adopted", bindingId: input.bindingId, artifactHash: compiled.artifactHash };
    };
    return inJobTransaction
      ? adopt()
      : withClientTransaction(this.client, { authorization }, adopt);
  }

  read(
    authorization: RuntimeAuthorizationContext,
    scope: PolicyBindingScope & BrowserScope,
  ): Promise<readonly PolicyBindingView[]> {
    return askingForGraph(this.client, authorization, scope, PolicyBindingNotFoundError, () =>
      this.readPlaced(authorization, scope),
    );
  }

  private async readPlaced(
    authorization: RuntimeAuthorizationContext,
    scope: PolicyBindingScope & BrowserScope,
  ): Promise<readonly PolicyBindingView[]> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const found = await this.client.query(
          // One statement pins membership, actor location, simulation time and all binding evidence.
          // The visible actor supplies one row even before its first adoption.
          `WITH ${COGNITIVE_OVERLAY_CTE}, actor AS MATERIALIZED (
             SELECT clockgrove.policy_binding_simulation_time($1,$2,$3,$5,$4) AS simulation_time
           ), bindings AS (
             SELECT b.*, r.binding_id IS NOT NULL AS retired
               FROM clockgrove.actor_policy_bindings b
               LEFT JOIN clockgrove.actor_policy_retirements r USING (tenant_id,binding_id)
              WHERE (b.tenant_id,b.world_id,b.timeline_id,b.actor_id)=($1,$2,$3,$4)
             UNION ALL
             SELECT b.*, pin.retired
               FROM cognitive_cut cut
               CROSS JOIN LATERAL jsonb_to_recordset(cut.manifest->'policyAdoptions') pin("bindingId" text,retired boolean)
               JOIN clockgrove.actor_policy_bindings b ON b.tenant_id=$1 AND b.world_id=$2
                 AND b.timeline_id=cut.parent_timeline_id AND b.actor_id=$4 AND b.binding_id=pin."bindingId"
           )
           SELECT binding.* FROM actor LEFT JOIN LATERAL (
             SELECT b.*, d.path,
          CASE WHEN b.retired THEN 'retired'
            WHEN version.state IS DISTINCT FROM 'active' OR head.version IS DISTINCT FROM b.source_version OR
              EXISTS (SELECT 1 FROM bindings newer
                WHERE newer.source_document_id=b.source_document_id
                  AND newer.adoption_ordinal > b.adoption_ordinal) THEN 'source-superseded'
            WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(b.belief_citations) cited
              LEFT JOIN LATERAL (
                SELECT candidates.* FROM (
                  SELECT projection.revision,projection.confidence,projection.status,0 AS priority
                    FROM clockgrove.actor_beliefs projection
                   WHERE (projection.tenant_id,projection.world_id,projection.timeline_id,projection.actor_id,projection.belief_id)=
                     ($1,$2,$3,$4,cited->>'beliefId')
                  UNION ALL
                  SELECT (event.payload->>'revision')::integer,(event.payload->>'confidence')::integer,event.payload->>'status',1
                    FROM cognitive_overlay event
                   WHERE event.timeline_id<>$3 AND event.actor_id=$4 AND event.event_type='BeliefRevised'
                     AND event.schema_version=2 AND event.payload->>'beliefId'=cited->>'beliefId'
                ) candidates ORDER BY priority,revision DESC LIMIT 1
              ) belief ON true
              WHERE belief.revision IS NULL OR (belief.revision > (cited ->> 'revision')::integer AND
                (belief.confidence < (cited ->> 'confidence')::integer OR belief.status <> 'active')))
              THEN 'belief-contradicted'
            WHEN actor.simulation_time >= b.expires_at THEN 'expired' ELSE 'active' END AS derived_state
         FROM bindings b
         JOIN clockgrove.actor_documents d ON (d.tenant_id,d.document_id)=(b.tenant_id,b.source_document_id)
         LEFT JOIN clockgrove.timeline_document_heads($1,$2,$3) head ON head.document_id=b.source_document_id
         LEFT JOIN clockgrove.actor_document_versions version ON (version.tenant_id,version.document_id,version.version)=
           (b.tenant_id,b.source_document_id,head.version)
           ) AS binding ON TRUE
           WHERE actor.simulation_time IS NOT NULL
           ORDER BY binding.source_document_id,binding.adoption_ordinal`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.actorId, scope.spaceId],
        );
        if (found.rows.length === 0) throw new PolicyBindingNotFoundError();
        if ((found.rows[0] as Row).binding_id === null) return [];
        return (found.rows as Row[]).map((row) => {
          const state = text(row, "derived_state");
          const validity: PolicyBindingState =
            state === "source-superseded" || state === "belief-contradicted"
              ? { status: "stale", reason: state }
              : state === "retired" || state === "expired" || state === "active"
                ? { status: state }
                : (() => {
                    throw new TypeError("Malformed derived binding state");
                  })();
          if (!Array.isArray(row.belief_citations) || !Array.isArray(row.validity_envelope))
            throw new TypeError("Malformed binding arrays");
          return {
            ...scope,
            ...validity,
            bindingId: text(row, "binding_id"),
            artifactHash: text(row, "artifact_hash"),
            source: {
              documentId: text(row, "source_document_id"),
              path: text(row, "path"),
              version: integer(row, "source_version"),
              sourceHash: text(row, "source_hash"),
            },
            adoptionOrdinal: integer(row, "adoption_ordinal"),
            beliefCitations: row.belief_citations.map(citation),
            confidence: integer(row, "confidence"),
            validityEnvelope: row.validity_envelope,
            adoptedAt: BigInt(text(row, "adopted_at")) as SimTimeMs,
            expiresAt: BigInt(text(row, "expires_at")) as SimTimeMs,
          };
        });
      },
    );
  }
}
