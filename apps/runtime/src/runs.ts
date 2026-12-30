import {
  type ArtifactStore,
  AuthorizationRefusedError,
  decodeCanonicalDocument,
  FORK_AUTHOR_GRANT,
  InspectorRateLimitedError,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import type {
  BoundPolicyEvaluation,
  CompiledPolicyArtifact,
  DecisionCounterfactualRequest,
  PrincipalId,
  RunInspectRequest,
  RunSearch,
  RunSearchRequest,
  RunWalk,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  canonicalBytes,
  consolidationPolicyOf,
  replayPolicyCounterfactual,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  type InspectorAccess,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  PostgreSqlRunReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { searchDecisionCalls } from "./decision-evidence.js";
import { INSPECT_GRANT } from "./inspector.js";
import { type ModelCallPage, type ModelCallSearch, searchModelCalls } from "./model-calls.js";
import { inspectionSpaces, type ModelCostQuery, queryModelCosts } from "./model-costs.js";
import type { ModelRerun, RerunBudget } from "./model-rerun.js";
import { type OwnerWorldQuery, queryOwnerWorlds } from "./owner-worlds.js";
import { rebuildTalk } from "./rebuild-talk.js";
import { type RerunEnvironment, sampleReruns, setRerunBudget } from "./rerun-model.js";
import { validateRerunPack } from "./rerun-pack.js";
import { loadRerunSource } from "./rerun-source.js";
import { compareUtilityDraft } from "./utility-counterfactual.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

/** The run inspector's routes (`docs/protocols/runs.md`). */
export const RUN_ROUTES = [
  "/v1/runtime/runs/inspect",
  "/v1/runtime/runs/search",
  "/v1/runtime/model-calls/search",
  "/v1/runtime/model-calls/rerun",
  "/v1/runtime/model-calls/rerun-budget",
  "/v1/runtime/model-costs/query",
  "/v1/runtime/private-worlds/inspect",
  "/v1/runtime/why/counterfactual",
] as const;

/** No run of the scope is reachable from the entry: an unknown and another world's are alike. */
export class RunNotFoundError extends Error {
  constructor() {
    super("run not found");
    this.name = "RunNotFoundError";
  }
}

/**
 * Run evidence for inspectors (Wave 5 §8): the causal inspector's `runtime:world-inspect` grant and
 * `operator_evidence` ceiling, rate limit and audit, with subject `agent-runs`. A walk shows a
 * protected payload's text only when the ceiling also holds `conversation`, the payloads' class;
 * metadata search never reads one.
 */
export class PostgreSqlRunInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  private readonly reader: PostgreSqlRunReader;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly artifacts: ArtifactStore,
  ) {
    this.audit = new PostgreSqlInspectorAudit(client);
    this.reader = new PostgreSqlRunReader(client, artifacts);
  }

  walk(
    input: RunInspectRequest,
    context: TrustedExecutionContext,
    privateWalk?: (input: RunInspectRequest) => Promise<RunWalk>,
  ): Promise<RunWalk> {
    return this.read(input, context, async (authorization) => {
      if (privateWalk && "runId" in input.entry && input.entry.runId.startsWith("private:"))
        return privateWalk(input);
      const runs = await this.reader.walk(authorization, input.scope, input.entry);
      if (runs.length === 0) throw new RunNotFoundError();
      return { entry: input.entry, runs };
    });
  }

  /** A private, branch-attributed replay of one retained policy evaluation or routine draft. */
  counterfactual(input: DecisionCounterfactualRequest, context: TrustedExecutionContext) {
    const unavailable = { status: "unavailable", reason: "source-or-preview-unavailable" } as const;
    return this.read(input, context, async (authorization) => {
      if (
        !context.grants.some((grant) => grant === FORK_AUTHOR_GRANT) ||
        !context.privacyCeiling.allowedCategories.includes("private_cognition")
      )
        return unavailable;
      if ("commandId" in input)
        return compareUtilityDraft(this.client, input, context, authorization);
      if (!context.privacyCeiling.allowedCategories.includes("conversation")) return unavailable;
      const { scope, runId, evaluationId, previewTimelineId } = input;
      const source = await this.reader.policyInput(authorization, scope, runId, evaluationId);
      if (!source) return unavailable;
      let recorded: BoundPolicyEvaluation;
      try {
        recorded = decodeCanonicalDocument(source.text) as BoundPolicyEvaluation;
        if (!recorded?.binding?.bindingId || typeof recorded.artifactHash !== "string")
          return unavailable;
      } catch {
        return unavailable;
      }
      return withClientTransaction(this.client, { authorization }, async () => {
        // The historic binding, original source version and active preview are all visible to this principal.
        const retained = await this.client.query(
          `SELECT a.artifact_bytes FROM clockgrove.actor_policy_bindings b
             JOIN clockgrove.compiled_policy_artifacts a USING (tenant_id,world_id,artifact_hash)
             JOIN clockgrove.actor_documents d ON (d.tenant_id,d.document_id)=(b.tenant_id,b.source_document_id)
             JOIN clockgrove.actor_document_versions v ON (v.tenant_id,v.document_id,v.version)=(b.tenant_id,b.source_document_id,b.source_version)
            WHERE (b.tenant_id,b.world_id,b.timeline_id,b.actor_id,b.binding_id,b.artifact_hash,b.adoption_ordinal)
                = ($1,$2,$3,$9,$10,$11,$12)
              AND d.state='active' AND v.state='active' AND NOT v.summary_withheld
              AND clockgrove.policy_counterfactual_preview($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            context.worldMembershipId,
            previewTimelineId,
            runId,
            evaluationId,
            source.actorId,
            recorded.binding.bindingId,
            recorded.artifactHash,
            recorded.binding.adoptionOrdinal,
          ],
        );
        const row = retained.rows[0] as { artifact_bytes: Uint8Array } | undefined;
        if (!row) return unavailable;
        let artifact: CompiledPolicyArtifact;
        try {
          artifact = decodeCanonicalDocument(row.artifact_bytes) as CompiledPolicyArtifact;
        } catch {
          return { status: "unavailable", reason: "incompatible-input" } as const;
        }
        const result = replayPolicyCounterfactual(
          { status: "compiled", artifactHash: recorded.artifactHash, artifact },
          recorded,
          input.interventions,
        );
        if (result.status !== "compared") return result;
        // Journal no command. The existing rate-limited inspection record carries the author's
        // allow decision, pinned source and result hashes together on the child timeline.
        const evidence = {
          version: 1,
          evaluationId,
          bindingId: recorded.binding.bindingId,
          source: sha256Hex(canonicalBytes({ runId, evaluationId })),
          artifactHash: recorded.artifactHash,
          inputHash: result.actual.evaluation.inputManifestHash,
          evaluatorVersion: result.scope.version,
          intervention: result.intervention,
          modelCalls: 0,
          actual: result.actual.evaluation.resultHash,
          hypothetical: result.hypothetical.evaluation.resultHash,
          actualOutcome: policyOutcome(result.actual.evaluation),
          hypotheticalOutcome: policyOutcome(result.hypothetical.evaluation),
          selection: result.selection,
        };
        const written = await this.client.query(
          `SELECT clockgrove.record_inspector_access($2,$6,$4,NULL,'allow','served','counterfactual-why',$9)
           WHERE clockgrove.policy_counterfactual_preview($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            context.worldMembershipId,
            previewTimelineId,
            runId,
            evaluationId,
            JSON.stringify(evidence),
          ],
        );
        if (written.rows.length === 0) return unavailable;
        return { ...result, previewTimelineId, privacyClass: "private_cognition" as const };
      });
    });
  }

  ownerWorlds(
    input: OwnerWorldQuery,
    context: TrustedExecutionContext,
    reader: WorldAuthorizationPort,
  ) {
    return this.read(input, context, async (authorization) => {
      const roles = context.roles.map(String);
      if (!roles.includes("owner") || roles.includes("actor"))
        throw new AuthorizationRefusedError("world owner required");
      await inspectionSpaces(this.client, reader, authorization, input.scope);
      return queryOwnerWorlds(this.client, authorization, input);
    });
  }

  modelCosts(
    input: ModelCostQuery,
    context: TrustedExecutionContext,
    reader: WorldAuthorizationPort,
  ) {
    return this.read(input, context, (authorization) =>
      queryModelCosts(this.client, reader, authorization, input),
    );
  }

  rerunBudget(input: RerunBudget, context: TrustedExecutionContext) {
    return this.read(input, context, async (authorization) => {
      const roles = context.roles.map(String);
      if (
        !roles.includes("owner") ||
        roles.includes("actor") ||
        context.principalId.startsWith("system:")
      )
        throw new AuthorizationRefusedError("rerun budget requires a world owner");
      return setRerunBudget(this.client, authorization, input.scope, input.limitMicrousd);
    });
  }

  async rerun(input: ModelRerun, context: TrustedExecutionContext, env: RerunEnvironment) {
    // Commit the inspection audit before sending any retained text to a provider.
    const source = await this.read(input, context, async (authorization) => {
      if (!context.privacyCeiling.allowedCategories.includes("conversation"))
        throw new AuthorizationRefusedError("conversation access refused");
      return loadRerunSource(
        this.client,
        this.artifacts,
        authorization,
        input.scope,
        input.feature,
        input.callId,
      );
    }).catch(async (error: unknown) => {
      // Either admission or the serialized audit write can hit the shared limit.
      if (error instanceof InspectorRateLimitedError)
        await this.audit.record(worldAuthorization(context), access(input, "deny", "rate-limited"));
      throw error;
    });
    if (source === null) return { status: "unavailable" } as const;
    const authorization = worldAuthorization(context);
    if (input.pack === undefined)
      return sampleReruns(this.client, authorization, input.scope, source, input, env);
    const candidate = await validateRerunPack(
      input.pack,
      input.scope.worldId,
      env.WORLD_PACK_LIMITS,
    );
    if (!candidate.ok) return { status: "invalid_pack", refusal: candidate.refusal } as const;
    if (source.feature === "decision") {
      const { request } = source;
      const consolidationAlias =
        request.promptVersion === "consolidation-evidence@1"
          ? consolidationPolicyOf(
              candidate.birth.resources
                .filter(({ kind }) => kind === "policies")
                .map(({ id, version, bytes, path }) => ({
                  id,
                  version,
                  value: decodeResource(bytes, path),
                })),
            ).modelAlias
          : undefined;
      const alias = input.alias ?? consolidationAlias ?? request.alias;
      const result = await sampleReruns(
        this.client,
        authorization,
        input.scope,
        source,
        { ...input, alias, consolidationAlias },
        env,
      );
      if (result.status !== "ok") return result;
      const before = request.question.instructions ?? null;
      const requestDiff = {
        ...(alias === request.alias ? {} : { alias: { before: request.alias, after: alias } }),
        ...(input.system === undefined || input.system === before
          ? {}
          : { system: { before, after: input.system } }),
      };
      return { requestDiff, ...result };
    }
    const rebuilt = await rebuildTalk(
      this.client,
      this.artifacts,
      authorization,
      input.scope,
      source,
      candidate.birth,
    );
    if (!rebuilt) return { status: "unavailable" } as const;
    const request = {
      ...rebuilt,
      alias: input.alias ?? rebuilt.alias,
      system: input.system ?? rebuilt.system,
    };
    const result = await sampleReruns(
      this.client,
      authorization,
      input.scope,
      { ...source, request },
      input,
      env,
    );
    if (result.status !== "ok") return result;
    const requestDiff = Object.fromEntries(
      (["alias", "system", "messages"] as const).flatMap((key) => {
        const before = source.request[key];
        const after = request[key];
        return JSON.stringify(before) === JSON.stringify(after) ? [] : [[key, { before, after }]];
      }),
    );
    return { requestDiff, ...result };
  }

  modelCalls(input: ModelCallSearch, context: TrustedExecutionContext): Promise<ModelCallPage> {
    if (input.feature === "decision")
      return this.read(input, context, (authorization) =>
        searchDecisionCalls(this.client, this.artifacts, authorization, input),
      );
    return this.read(input, context, (authorization) =>
      withClientTransaction(this.client, { authorization }, () =>
        searchModelCalls(this.client, input, context),
      ),
    );
  }

  search(input: RunSearchRequest, context: TrustedExecutionContext): Promise<RunSearch> {
    return this.read(input, context, async (authorization) => ({
      runs: await this.reader.search(authorization, input),
    }));
  }

  /** Records a refused access under the requested tenant, whether or not the principal is a member. */
  deny(
    input: { readonly scope: RunInspectRequest["scope"] },
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void> {
    return this.audit.record(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      access(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }

  private async read<T>(
    input: { readonly scope: RunInspectRequest["scope"] },
    context: TrustedExecutionContext,
    run: (authorization: ReturnType<typeof worldAuthorization>) => Promise<T>,
  ): Promise<T> {
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
      if (!context.privacyCeiling.allowedCategories.includes("operator_evidence"))
        throw new AuthorizationRefusedError("inspection ceiling refused");
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
    const authorization = worldAuthorization(context);
    await this.audit.admit(authorization);
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const output = await run(authorization);
      reasonCode = "served";
      return output;
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) reasonCode = "authority-mismatch";
      if (error instanceof RunNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(
        authorization,
        access(input, reasonCode === "authority-mismatch" ? "deny" : "allow", reasonCode),
      );
    }
  }
}

function policyOutcome(evaluation: BoundPolicyEvaluation) {
  return evaluation.outcome.status === "evaluated"
    ? evaluation.outcome.proposal.kind
    : evaluation.outcome.status;
}

function access(
  input: { readonly scope: RunInspectRequest["scope"] },
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return {
    subject: "agent-runs",
    ...("ownerWorlds" in input ? { entryId: "private-worlds" as const } : {}),
    ...("callId" in input && "count" in input ? { entryId: "rerun" as const } : {}),
    worldId,
    timelineId,
    spaceId,
    decision,
    reasonCode,
  };
}
