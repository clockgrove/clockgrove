import {
  type AuthoringWorkflowSnapshot,
  AuthorizationRefusedError,
  type BranchChangesetCatalog,
  canonicalBytes,
  decodeForkRequest,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
} from "@clockgrove/application";
import { decodeOpaqueId, exactKeys, type PromotionAnswer, type RunId } from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import { compileWorldChangeset } from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";
import {
  type AuthoringWorkflowKey,
  type AuthoringWorkflowRecord,
  PostgreSqlArtifactStore,
  PostgreSqlAuthoringWorkflowStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlTimelineForks,
  PostgreSqlWorldAuthorizationReader,
  PostgreSqlWorldOwnerReader,
  readTransferPromotion,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { installedChangesetCatalog } from "./authoring-catalog.js";
import { type AuthoringWorkflowEffects, resumeAuthoringWorkflow } from "./authoring-workflow.js";
import { applyBranchChangeset } from "./branch-changesets.js";
import { PostgreSqlPreviewComparison } from "./preview-comparison.js";
import { commitPhysicalPromotion, reviewPhysicalPromotion } from "./transfer-promotion.js";

export interface NativeAuthoringRequest {
  readonly source: "hand-authored";
  readonly changesetHash: string;
  readonly needsAnswers: boolean;
  readonly authorPrincipalId: string;
  readonly spaceId: string;
  readonly changeset: unknown;
  readonly caller: Pick<TrustedExecutionContext, "callerKind" | "facts" | "authentication">;
}

function requestOf(value: unknown): NativeAuthoringRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("native authoring request required");
  const request = value as NativeAuthoringRequest;
  const keys = Object.keys(request).sort().join(",");
  if (
    keys !== "authorPrincipalId,caller,changeset,changesetHash,needsAnswers,source,spaceId" ||
    request.source !== "hand-authored" ||
    typeof request.needsAnswers !== "boolean" ||
    typeof request.changesetHash !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(request.changesetHash) ||
    !request.caller ||
    typeof request.caller !== "object"
  )
    throw new TypeError("invalid native authoring request");
  decodeOpaqueId(request.authorPrincipalId, "PrincipalId");
  decodeOpaqueId(request.spaceId, "SpaceId");
  return request;
}

/** Admission takes identity from the authenticated caller; changeset data cannot select its author. */
export async function admitNativeAuthoringWorkflow(
  store: PostgreSqlAuthoringWorkflowStore,
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  applicationRunId: RunId,
  author: TrustedExecutionContext,
  scope: RuntimeAuthorizationScope,
  changeset: unknown,
  now: bigint,
  needsAnswers = false,
) {
  if (
    authorization.tenantId !== scope.tenantId ||
    authorization.principalId !== `system:world:${scope.worldId}` ||
    author.tenantId !== scope.tenantId ||
    author.worldId !== scope.worldId ||
    author.timelineId !== scope.timelineId ||
    author.spaceId !== scope.spaceId ||
    !author.grants.some((grant) => grant === "runtime:world-author")
  )
    throw new AuthorizationRefusedError("workflow admission requires its current live author");
  const { plan } = await compileLive(client, author, scope, changeset);
  if (plan.status !== "applicable") throw new TypeError("invalid hand-authored changeset");
  const { callerKind, facts, authentication } = author;
  return store.register(
    authorization,
    {
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
      applicationRunId,
      request: {
        source: "hand-authored",
        changesetHash: plan.changesetHash,
        needsAnswers,
        authorPrincipalId: author.principalId,
        spaceId: scope.spaceId,
        changeset,
        caller: { callerKind, facts, authentication },
      } satisfies NativeAuthoringRequest,
    },
    now,
  );
}

async function compileLive(
  client: PostgreSqlClient,
  author: TrustedExecutionContext,
  scope: RuntimeAuthorizationScope,
  changeset: unknown,
) {
  const reader = new PostgreSqlWorldOwnerReader(client);
  const installed = await reader.installedAuthoringResources(author, scope);
  const catalog = installedChangesetCatalog(installed, { commands: [], commandEffects: [] });
  const owner = await reader.hydrate(author, scope);
  const world = owner.document.state;
  const plan = compileWorldChangeset(changeset, {
    ...catalog,
    world,
    routedPartitionId: owner.partitionId,
    heads: [{ partitionId: owner.partitionId, revision: owner.revision }],
  });
  return { plan, catalog };
}

/** Reconstruct the original author with current canonical membership on every invocation. */
export async function resumeNativeAuthoringWorkflow(
  store: PostgreSqlAuthoringWorkflowStore,
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  key: AuthoringWorkflowKey,
  now: bigint,
) {
  const record = await store.read(authorization, key);
  const request = requestOf(record.request);
  const scope = {
    tenantId: record.tenantId,
    worldId: record.worldId,
    timelineId: record.timelineId,
    spaceId: decodeOpaqueId(request.spaceId, "SpaceId"),
  };
  const authority = await new PostgreSqlWorldAuthorizationReader(client).resolveWorld(
    decodeOpaqueId(request.authorPrincipalId, "PrincipalId"),
    scope,
  );
  if (!authority || authority.banned || !authority.grants.some((g) => g === "runtime:world-author"))
    throw new AuthorizationRefusedError("current authoring membership required");
  const author = constructTrustedExecutionContext({
    version: 1,
    ...scope,
    ...request.caller,
    principalId: authority.principalId,
    worldMembershipId: authority.membershipId,
    personaId: authority.personaId,
    roles: authority.roles,
    grants: authority.grants,
    privacyCeiling: authority.privacyCeiling,
    correlationId: key.applicationRunId,
    requestId: key.applicationRunId,
    codeVersion: "authoring-workflow",
    protocolVersion: 1,
  });
  const effects = new PostgreSqlAuthoringWorkflowEffects(client, authorization, record, author);
  return resumeAuthoringWorkflow(store, authorization, key, now, effects);
}

/** Native services retain their own receipts on a separate connection from the workflow lock. */
export class PostgreSqlAuthoringWorkflowEffects implements AuthoringWorkflowEffects {
  private readonly branches: PostgreSqlBranchTimelines;
  private readonly forks: PostgreSqlTimelineForks;
  private readonly request: NativeAuthoringRequest;
  private readonly scope: RuntimeAuthorizationScope;
  private readonly promotionId: string;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
    private readonly record: AuthoringWorkflowRecord,
    private readonly author: TrustedExecutionContext,
  ) {
    this.request = requestOf(record.request);
    this.scope = {
      tenantId: record.tenantId,
      worldId: record.worldId,
      timelineId: record.timelineId,
      spaceId: decodeOpaqueId(this.request.spaceId, "SpaceId"),
    };
    this.branches = new PostgreSqlBranchTimelines(client, {
      artifacts: new PostgreSqlArtifactStore(client),
      decodeResource,
    });
    this.forks = new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    });
    this.promotionId = `authoring:${record.applicationRunId}:promotion`;
    if (
      author.principalId !== this.request.authorPrincipalId ||
      author.timelineId !== record.timelineId
    )
      throw new AuthorizationRefusedError("workflow author mismatch");
  }

  async validate(_stepId: string) {
    const { plan } = await compileLive(
      this.client,
      this.author,
      this.scope,
      this.request.changeset,
    );
    return plan.status === "applicable" && plan.changesetHash === this.request.changesetHash
      ? { type: "validated" as const }
      : { type: "reject" as const, reasonCode: "invalid-hand-authored-changeset" };
  }

  private async cut() {
    return this.forks.fork(
      this.author,
      decodeForkRequest({
        version: 1,
        tenantId: this.scope.tenantId,
        worldId: this.scope.worldId,
        parentTimelineId: this.scope.timelineId,
        forkRequestId: `authoring:${this.record.applicationRunId}:preview`,
      }),
    );
  }
  async fork(_stepId: string) {
    const cut = await this.cut();
    return {
      type: "preview_created" as const,
      branchTimelineId: cut.branchTimelineId,
      manifestHash: cut.manifestHash,
    };
  }
  private branch(snapshot: AuthoringWorkflowSnapshot): RuntimeAuthorizationScope {
    if (!snapshot.evidence.branchTimelineId) throw new Error("workflow branch evidence required");
    return { ...this.scope, timelineId: snapshot.evidence.branchTimelineId };
  }
  private async catalog(): Promise<BranchChangesetCatalog> {
    const installed = await new PostgreSqlWorldOwnerReader(this.client).installedAuthoringResources(
      this.author,
      this.scope,
    );
    return installedChangesetCatalog(installed, { commands: [], commandEffects: [] });
  }
  async apply(_stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    const result = await applyBranchChangeset(
      this.client,
      this.branches,
      this.author,
      this.branch(snapshot),
      this.request.changeset,
      await this.catalog(),
    );
    if (
      !("commands" in result) ||
      result.status !== "ready" ||
      result.commands.some((c) => c.receipt?.status !== "committed")
    )
      throw new Error(`authoring apply refused: ${result.status}`);
    return { type: "preview_applied" as const, receipts: result.commands.map((c) => c.commandId) };
  }
  async compare(_stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    const cut = await this.cut();
    if (cut.manifestHash !== snapshot.evidence.manifestHash)
      throw new Error("workflow fork identity conflict");
    const comparison = await new PostgreSqlPreviewComparison(this.client).inspectAuthoring(
      this.author,
      this.branch(snapshot),
      cut,
      this.branches,
    );
    return {
      type: "comparison_ready" as const,
      comparisonHash: `sha256:${sha256Hex(canonicalBytes(comparison))}`,
    };
  }
  async preparation(snapshot: AuthoringWorkflowSnapshot, answers: readonly PromotionAnswer[] = []) {
    return reviewPhysicalPromotion(
      this.client,
      this.branches,
      this.author,
      this.branch(snapshot),
      this.request.changeset,
      await this.catalog(),
      this.promotionId,
      answers,
    );
  }
  async rebase(_stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    const plan = await this.preparation(snapshot);
    if (!("changesetHash" in plan)) throw new Error(`authoring rebase refused: ${plan.status}`);
    return {
      type: "rebased" as const,
      outcome: "ready" as const,
      changesetHash: plan.changesetHash,
      conflicts: [],
    };
  }
  async promote(_stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    const decision = snapshot.evidence.confirmationDecisionId;
    if (!decision) throw new Error("authorized promotion confirmation required");
    const payload = await new PostgreSqlAuthoringWorkflowStore(this.client).eventPayload(
      this.authorization,
      this.record,
      decision,
    );
    if (!payload) throw new Error("promotion confirmation payload required");
    const confirmation = payload.confirmation;
    if (!confirmation || typeof confirmation !== "object" || Array.isArray(confirmation))
      throw new TypeError("promotion confirmation required");
    const confirmed = confirmation as Record<string, unknown>;
    exactKeys(confirmed, ["decision", "operationsHash"], [], "confirmation");
    if (confirmed.decision !== "confirm" || typeof confirmed.operationsHash !== "string")
      throw new TypeError("invalid promotion confirmation");
    if (!Array.isArray(payload.answers)) throw new TypeError("promotion answers required");
    const answers: PromotionAnswer[] = payload.answers.map((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new TypeError("invalid promotion answer");
      exactKeys(value, ["questionId", "choice"], [], "answer");
      if (
        typeof value.questionId !== "string" ||
        (value.choice !== "apply_proposed" && value.choice !== "cancel_promotion")
      )
        throw new TypeError("invalid promotion answer");
      return { questionId: value.questionId, choice: value.choice };
    });
    const result = await commitPhysicalPromotion(
      this.client,
      this.branches,
      this.author,
      this.branch(snapshot),
      this.request.changeset,
      await this.catalog(),
      this.promotionId,
      answers,
      { decision: "confirm", operationsHash: confirmed.operationsHash },
    );
    if (!("receipts" in result)) throw new Error(`authoring promotion refused: ${result.status}`);
    return {
      type: "promoted" as const,
      receipts: result.receipts.map((receipt) => decodeOpaqueId(receipt.commandId, "CommandId")),
    };
  }
  async reconcilePromotion(_snapshot: AuthoringWorkflowSnapshot) {
    if (!this.author.worldMembershipId)
      throw new AuthorizationRefusedError("current membership required");
    const result = await readTransferPromotion(
      this.client,
      this.author,
      this.scope,
      this.author.worldMembershipId,
      this.promotionId,
    );
    return result
      ? {
          status: "committed" as const,
          receipts: result.receipts.map((receipt) =>
            decodeOpaqueId(receipt.commandId, "CommandId"),
          ),
        }
      : { status: "untouched" as const };
  }
  async archive(snapshot: AuthoringWorkflowSnapshot) {
    await this.branches.archive(this.author, this.branch(snapshot).timelineId);
  }
}
