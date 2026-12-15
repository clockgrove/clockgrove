import {
  type AuthoringWorkflowEvent,
  type AuthoringWorkflowSnapshot,
  AuthorizationRefusedError,
  type BranchChangesetCatalog,
  canonicalBytes,
  decodeCanonicalNode,
  decodeForkRequest,
  encodeCanonicalNode,
  isAuthoringWorkflowTerminal,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type AuthorityDecision,
  decodeOpaqueId,
  exactKeys,
  type PromotionAnswer,
  type RunId,
} from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import { compileWorldChangeset } from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";
import type { ModelGateway } from "@clockgrove/model-gateway";
import {
  type AuthoringWorkflowEventPayload,
  type AuthoringWorkflowKey,
  type AuthoringWorkflowRecord,
  PostgreSqlArtifactStore,
  PostgreSqlAuthoringWorkflowStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlTimelineForks,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { installedChangesetCatalog } from "./authoring-catalog.js";
import { compileAuthoringRequest } from "./authoring-compiler.js";
import { type AuthoringWorkflowEffects, resumeAuthoringWorkflow } from "./authoring-workflow.js";
import { applyBranchChangeset } from "./branch-changesets.js";
import { PostgreSqlPreviewComparison } from "./preview-comparison.js";
import { commitPhysicalPromotion, reviewPhysicalPromotion } from "./transfer-promotion.js";

export interface HandAuthoredRequest {
  readonly source: "hand-authored";
  readonly changesetHash: string;
  readonly needsAnswers: boolean;
  readonly delivery?: "durable";
  readonly authorPrincipalId: string;
  readonly spaceId: string;
  readonly changeset: unknown;
  readonly caller: Pick<TrustedExecutionContext, "callerKind" | "facts" | "authentication">;
}

export interface CompilerAuthoringRequest {
  readonly source: "compiler";
  readonly request: string;
  readonly authorPrincipalId: string;
  readonly spaceId: string;
  readonly caller: HandAuthoredRequest["caller"];
}
export type NativeAuthoringRequest = HandAuthoredRequest | CompilerAuthoringRequest;
export interface AuthoringCompilerPorts {
  readonly gateway: ModelGateway;
  readonly alias: string;
  readonly commandCatalog: Pick<BranchChangesetCatalog, "commands" | "commandEffects">;
}

export interface NativeAuthoringWorkflowEnvelope extends AuthoringWorkflowKey {
  readonly worldId: RuntimeAuthorizationScope["worldId"];
}

export interface NativeAuthoringWorkflowPorts {
  readonly store: PostgreSqlAuthoringWorkflowStore;
  /** A separate operation-owned connection; native receipts outlive a lost workflow commit. */
  readonly client: PostgreSqlClient;
  readonly membership: WorldAuthorizationPort;
  readonly now: () => bigint;
  readonly compiler?: AuthoringCompilerPorts;
  /** Public authoring stops after applied preview; comparison has separate inspection authority. */
  readonly stopAtPreviewReady?: boolean;
  readonly durablePhase?: "fork" | "apply" | "abandon";
}

export interface NativeAuthoringDecision {
  readonly authorization: RuntimeAuthorizationContext;
  readonly eventId: string;
  readonly event: Extract<
    AuthoringWorkflowEvent,
    { type: "answers" | "review" | "confirmation" | "cancel" }
  >;
  readonly decision: AuthorityDecision;
  readonly payload?: AuthoringWorkflowEventPayload;
}

/** Event admission and its authority decision commit together. Retrying that exact decision
 * after a lost acknowledgement also resumes the native process from its durable state. */
export async function decideNativeAuthoringWorkflow(
  input: NativeAuthoringWorkflowEnvelope,
  ports: NativeAuthoringWorkflowPorts,
  human: NativeAuthoringDecision,
) {
  const record = await ports.store.read(human.authorization, input);
  if (record.worldId !== input.worldId)
    throw new AuthorizationRefusedError("workflow world mismatch");
  await ports.store.submitEvent(
    human.authorization,
    input,
    human.eventId,
    human.event,
    human.decision,
    ports.now(),
    human.payload,
  );
  return runNativeAuthoringWorkflow(input, ports);
}

/** Drive runnable steps until a canonical human wait or terminal outcome. A later invocation
 * observes admitted decisions in PostgreSQL and continues with the original effect identities. */
export async function runNativeAuthoringWorkflow(
  input: NativeAuthoringWorkflowEnvelope,
  ports: NativeAuthoringWorkflowPorts,
) {
  const key = { tenantId: input.tenantId, applicationRunId: input.applicationRunId };
  const authorization = authoringSystem(input);
  const record = await ports.store.read(authorization, key);
  if (record.worldId !== input.worldId)
    throw new AuthorizationRefusedError("workflow world mismatch");
  const request = requestOf(record.request);
  if (
    (request.source === "hand-authored" && request.delivery === "durable") !==
    (ports.durablePhase !== undefined)
  )
    throw new AuthorizationRefusedError("workflow delivery mismatch");
  if (ports.durablePhase === "abandon") {
    return abandonDurablePreview(input, ports.store, ports.now);
  }
  let snapshot = record.snapshot;
  while (!isAuthoringWorkflowTerminal(snapshot.state)) {
    if (ports.durablePhase === "fork" && snapshot.state === "preview_applying") return snapshot;
    if (ports.stopAtPreviewReady && snapshot.state === "preview_ready") return snapshot;
    const next = await resumeNativeAuthoringWorkflow(
      ports.store,
      ports.client,
      authorization,
      key,
      ports.now,
      ports.membership,
      ports.compiler,
      ports.stopAtPreviewReady,
    );
    if (next.revision === snapshot.revision) return next;
    snapshot = next;
    if (snapshot.state.endsWith("_wait")) return snapshot;
  }
  return snapshot;
}

function authoringSystem(input: NativeAuthoringWorkflowEnvelope) {
  return {
    tenantId: input.tenantId,
    principalId: decodeOpaqueId(`system:world:${input.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
}

export async function abandonDurablePreview(
  input: NativeAuthoringWorkflowEnvelope,
  store: PostgreSqlAuthoringWorkflowStore,
  now: () => bigint,
) {
  const authorization = authoringSystem(input);
  return store.withWorkflowLock(authorization, input, async (scoped, record) => {
    const { snapshot } = record;
    const request = requestOf(record.request);
    if (
      record.worldId !== input.worldId ||
      request.source !== "hand-authored" ||
      request.delivery !== "durable"
    )
      throw new AuthorizationRefusedError("durable preview required");
    if (snapshot.state !== "preview_applying") return snapshot;
    const branch = snapshot.evidence.branchTimelineId;
    if (!branch) throw new Error("missing durable fork");
    await scoped.archiveBranch(authorization, input, branch);
    return scoped.transition(
      authorization,
      input,
      `${input.applicationRunId}:${snapshot.revision}:abandon`,
      snapshot.revision,
      { type: "fail", reasonCode: "preview-resume-unavailable" },
      now(),
    );
  });
}

function requestOf(value: unknown): NativeAuthoringRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("native authoring request required");
  const request = value as NativeAuthoringRequest;
  const keys = Object.keys(request).sort().join(",");
  const valid =
    request.source === "hand-authored"
      ? (keys === "authorPrincipalId,caller,changeset,changesetHash,needsAnswers,source,spaceId" ||
          (keys ===
            "authorPrincipalId,caller,changeset,changesetHash,delivery,needsAnswers,source,spaceId" &&
            request.delivery === "durable")) &&
        typeof request.needsAnswers === "boolean" &&
        typeof request.changesetHash === "string" &&
        /^sha256:[a-f0-9]{64}$/u.test(request.changesetHash)
      : request.source === "compiler" &&
        keys === "authorPrincipalId,caller,request,source,spaceId" &&
        typeof request.request === "string" &&
        request.request.trim().length > 0;
  if (!valid || !request.caller || typeof request.caller !== "object")
    throw new TypeError("invalid native authoring request");
  decodeOpaqueId(request.authorPrincipalId, "PrincipalId");
  decodeOpaqueId(request.spaceId, "SpaceId");
  exactKeys(request.caller, ["callerKind", "facts", "authentication"], [], "authoring.caller");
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
  durable = false,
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
        ...(durable ? { delivery: "durable" as const } : {}),
        authorPrincipalId: author.principalId,
        spaceId: scope.spaceId,
        changeset,
        caller: { callerKind, facts, authentication },
      } satisfies NativeAuthoringRequest,
    },
    now,
  );
}

/** Admit creator text without treating a model proposal as a stored or validated changeset. */
export async function admitCompilerAuthoringWorkflow(
  store: PostgreSqlAuthoringWorkflowStore,
  authorization: RuntimeAuthorizationContext,
  applicationRunId: RunId,
  author: TrustedExecutionContext,
  scope: RuntimeAuthorizationScope,
  request: string,
  now: bigint,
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
  const { callerKind, facts, authentication } = author;
  const input = requestOf({
    source: "compiler",
    request,
    authorPrincipalId: author.principalId,
    spaceId: scope.spaceId,
    caller: { callerKind, facts, authentication },
  });
  return store.register(authorization, { ...scope, applicationRunId, request: input }, now);
}

async function compileLive(
  client: PostgreSqlClient,
  author: TrustedExecutionContext,
  scope: RuntimeAuthorizationScope,
  changeset: unknown,
  commandCatalog: Pick<BranchChangesetCatalog, "commands" | "commandEffects"> = {
    commands: [],
    commandEffects: [],
  },
) {
  const reader = new PostgreSqlWorldOwnerReader(client);
  const installed = await reader.installedAuthoringResources(author, scope);
  const catalog = installedChangesetCatalog(installed, commandCatalog);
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
  now: bigint | (() => bigint),
  membership: WorldAuthorizationPort,
  compiler?: AuthoringCompilerPorts,
  stopAtPreviewReady = false,
) {
  const record = await store.read(authorization, key);
  if (isAuthoringWorkflowTerminal(record.snapshot.state)) return record.snapshot;
  const request = requestOf(record.request);
  const scope = {
    tenantId: record.tenantId,
    worldId: record.worldId,
    timelineId: record.timelineId,
    spaceId: decodeOpaqueId(request.spaceId, "SpaceId"),
  };
  const authority = await membership.resolveWorld(
    decodeOpaqueId(request.authorPrincipalId, "PrincipalId"),
    scope,
  );
  const currentAuthor =
    authority &&
    !authority.banned &&
    authority.grants.some((grant) => grant === "runtime:world-author")
      ? authority
      : undefined;
  if (!currentAuthor) {
    const cancellation = (await store.pendingEvents(authorization, key)).some(
      (event) => (event as { type?: string }).type === "cancel",
    );
    const expires =
      record.snapshot.waitExpiresAt !== undefined &&
      (typeof now === "function" ? now() : now) >= record.snapshot.waitExpiresAt;
    if (!cancellation && !expires && record.snapshot.state !== "promoting")
      throw new AuthorizationRefusedError("current authoring membership required");
  }
  const author = constructTrustedExecutionContext({
    version: 1,
    ...request.caller,
    ...scope,
    principalId: request.authorPrincipalId,
    ...(currentAuthor
      ? { worldMembershipId: currentAuthor.membershipId, personaId: currentAuthor.personaId }
      : {}),
    roles: currentAuthor?.roles ?? [],
    grants: currentAuthor?.grants ?? [],
    privacyCeiling: currentAuthor?.privacyCeiling ?? { version: 1, allowedCategories: [] },
    correlationId: key.applicationRunId,
    requestId: key.applicationRunId,
    codeVersion: "authoring-workflow",
    protocolVersion: 1,
  });
  return resumeAuthoringWorkflow(
    store,
    authorization,
    key,
    now,
    async (record, scoped) => {
      let changeset: unknown;
      if (request.source === "compiler") {
        const receipt = await scoped.compilationReceipt(authorization, key);
        if (receipt) {
          const retained = JSON.parse(receipt) as { changeset?: unknown };
          if (retained.changeset !== undefined) changeset = decodeCanonicalNode(retained.changeset);
        }
        if (record.snapshot.evidence.answersDecisionId) {
          const payload = await scoped.eventPayload(
            authorization,
            key,
            record.snapshot.evidence.answersDecisionId,
          );
          changeset =
            payload?.changeset === undefined ? undefined : decodeCanonicalNode(payload.changeset);
        }
      }
      const effects = new PostgreSqlAuthoringWorkflowEffects(
        client,
        authorization,
        record,
        author,
        compiler,
        changeset,
      );
      return effects;
    },
    stopAtPreviewReady,
  );
}

/** Native services retain their own receipts on a separate connection from the workflow lock. */
export class PostgreSqlAuthoringWorkflowEffects implements AuthoringWorkflowEffects {
  private readonly branches: PostgreSqlBranchTimelines;
  private readonly forks: PostgreSqlTimelineForks;
  private readonly request: NativeAuthoringRequest;
  private readonly scope: RuntimeAuthorizationScope;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
    private readonly record: AuthoringWorkflowRecord,
    private readonly author: TrustedExecutionContext,
    private readonly compiler?: AuthoringCompilerPorts,
    private readonly compiledChangeset?: unknown,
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
    if (
      author.principalId !== this.request.authorPrincipalId ||
      author.timelineId !== record.timelineId
    )
      throw new AuthorizationRefusedError("workflow author mismatch");
  }

  private get changeset(): unknown {
    return this.request.source === "hand-authored"
      ? this.request.changeset
      : this.compiledChangeset;
  }
  private get changesetHash(): string | undefined {
    return this.request.source === "hand-authored"
      ? this.request.changesetHash
      : this.record.snapshot.evidence.changesetHash;
  }
  async compile(stepId: string) {
    if (this.request.source !== "compiler" || !this.compiler)
      throw new Error("configured authoring compiler required");
    const result = await compileAuthoringRequest({
      client: this.client,
      author: this.author,
      scope: this.scope,
      ...this.compiler,
      runId: stepId,
      request: this.request.request,
    });
    const compilation = JSON.stringify({
      ...result,
      ...(result.status === "proposed"
        ? {
            changeset: encodeCanonicalNode(result.changeset),
            plan: encodeCanonicalNode(result.plan),
          }
        : {}),
    });
    if (result.status === "refused")
      return { type: "reject" as const, reasonCode: result.code, compilation };
    if (result.plan.status === "refused")
      return { type: "reject" as const, reasonCode: "invalid-compiler-changeset", compilation };
    return {
      type: "compiled" as const,
      changesetHash: result.plan.changesetHash,
      needsAnswers: result.plan.status === "needs_answers",
      compilation,
    };
  }

  async validate(_stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    const { plan } = await compileLive(
      this.client,
      this.author,
      this.scope,
      this.changeset,
      this.compiler?.commandCatalog,
    );
    return plan.status === "applicable" &&
      plan.changesetHash === this.changesetHash &&
      snapshot.evidence.changesetHash === this.changesetHash
      ? { type: "validated" as const }
      : { type: "reject" as const, reasonCode: "invalid-hand-authored-changeset" };
  }

  private promotionId(snapshot: AuthoringWorkflowSnapshot) {
    // Confirmation advances exactly one revision; rebasing advances twice before promoting.
    const offset =
      snapshot.state === "rebasing" ? 2n : snapshot.state === "promotion_wait" ? 1n : 0n;
    if (!["rebasing", "promotion_wait", "promoting"].includes(snapshot.state))
      throw new Error("promotion step identity requires its preparation or execution state");
    return `${snapshot.applicationRunId}:${snapshot.revision + offset}:promoting`;
  }
  private async cut(stepId?: string) {
    const forkStep =
      stepId ??
      (await new PostgreSqlAuthoringWorkflowStore(this.client).stepIdForEvent(
        this.authorization,
        this.record,
        "preview_created",
      ));
    if (!forkStep) throw new Error("durable fork step identity required");
    return this.forks.fork(
      this.author,
      decodeForkRequest({
        version: 1,
        tenantId: this.scope.tenantId,
        worldId: this.scope.worldId,
        parentTimelineId: this.scope.timelineId,
        forkRequestId: forkStep,
      }),
    );
  }
  async fork(stepId: string) {
    const cut = await this.cut(stepId);
    return {
      type: "preview_created" as const,
      branchTimelineId: cut.branchTimelineId,
      manifestHash: cut.manifestHash,
    };
  }
  async recoverFork(stepId: string) {
    const recovered = await new PostgreSqlAuthoringWorkflowStore(this.client).recoverFork(
      this.authorization,
      this.record,
      stepId,
    );
    return recovered ? { type: "preview_created" as const, ...recovered } : undefined;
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
    return installedChangesetCatalog(
      installed,
      this.compiler?.commandCatalog ?? { commands: [], commandEffects: [] },
    );
  }
  /** The apply step binds the original changeset identity and ordered native receipts in its
   * immutable transition; native command IDs remain hashes of that unchanged authored intent. */
  async apply(_stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    const result = await applyBranchChangeset(
      this.client,
      this.branches,
      this.author,
      this.branch(snapshot),
      this.changeset,
      await this.catalog(),
    );
    if (
      !("commands" in result) ||
      result.status !== "ready" ||
      result.commands.some((c) => c.receipt?.status !== "committed")
    )
      return { type: "fail" as const, reasonCode: `preview-apply-${result.status}` };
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
      (this.changeset as { changesetId: string }).changesetId,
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
      this.changeset,
      await this.catalog(),
      this.promotionId(snapshot),
      answers,
    );
  }
  async rebase(_stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    const plan = await this.preparation(snapshot);
    if (!("changesetHash" in plan)) {
      if (plan.status !== "needs_answers")
        return { type: "fail" as const, reasonCode: `rebase-${plan.status}` };
      const irreconcilable = plan.questions.some(
        (question) => !question.choices.includes("apply_proposed"),
      );
      // This only prepares a proposed rebase. The human must still submit those exact answers
      // and explicitly confirm its native operations hash before any live command is admitted.
      const proposed = irreconcilable
        ? undefined
        : await this.preparation(
            snapshot,
            plan.questions.map((question) => ({
              questionId: question.questionId,
              choice: "apply_proposed",
            })),
          );
      if (!irreconcilable && (!proposed || !("changesetHash" in proposed)))
        return { type: "fail" as const, reasonCode: "rebase-unavailable" };
      return {
        type: "rebased" as const,
        outcome: irreconcilable ? ("conflicted" as const) : ("ready" as const),
        changesetHash:
          proposed && "changesetHash" in proposed ? proposed.changesetHash : this.changesetHash!,
        conflicts: plan.questions.map((question) => ({
          operationId: question.opId,
          classification: question.kind,
          evidenceHash: `sha256:${sha256Hex(canonicalBytes(question))}`,
        })),
      };
    }
    return {
      type: "rebased" as const,
      outcome: "ready" as const,
      changesetHash: plan.changesetHash,
      conflicts: [],
    };
  }
  async promote(stepId: string, snapshot: AuthoringWorkflowSnapshot) {
    if (stepId !== this.promotionId(snapshot)) throw new Error("promotion step identity conflict");
    const retained = await this.reconcilePromotion(snapshot);
    if (retained.status === "committed")
      return { type: "promoted" as const, receipts: retained.receipts };
    if (
      !this.author.grants.some((grant) => grant === "runtime:world-author") ||
      !this.author.grants.some((grant) => grant === "runtime:world-command")
    )
      return {
        type: "fail" as const,
        reasonCode: "promotion-authority-unavailable",
        promotion: retained,
      };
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
    const prepared = await this.preparation(snapshot, answers);
    if (
      !("changesetHash" in prepared) ||
      prepared.changesetHash !== snapshot.evidence.rebasedChangesetHash
    )
      return {
        type: "fail" as const,
        reasonCode: "promotion-rebase-changed",
        promotion: await this.reconcilePromotion(snapshot),
      };
    const result = await commitPhysicalPromotion(
      this.client,
      this.branches,
      this.author,
      this.branch(snapshot),
      this.changeset,
      await this.catalog(),
      this.promotionId(snapshot),
      answers,
      { decision: "confirm", operationsHash: confirmed.operationsHash },
    );
    if (!("receipts" in result) || result.status !== "committed")
      return {
        type: "fail" as const,
        reasonCode: `promotion-${result.status}`,
        promotion: await this.reconcilePromotion(snapshot),
      };
    return {
      type: "promoted" as const,
      receipts: result.receipts.map((receipt) => decodeOpaqueId(receipt.commandId, "CommandId")),
    };
  }
  async reconcilePromotion(snapshot: AuthoringWorkflowSnapshot) {
    return new PostgreSqlAuthoringWorkflowStore(this.client).reconcilePromotion(
      this.authorization,
      this.record,
      this.promotionId(snapshot),
    );
  }
  async archive(snapshot: AuthoringWorkflowSnapshot) {
    await new PostgreSqlAuthoringWorkflowStore(this.client).archiveBranch(
      this.authorization,
      this.record,
      this.branch(snapshot).timelineId,
    );
  }
}
