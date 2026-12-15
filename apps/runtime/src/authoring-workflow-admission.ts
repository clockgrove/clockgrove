import {
  AuthorizationRefusedError,
  canonicalBytes,
  decodeCanonicalNode,
  decodeForkRequest,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type AuthoringWorkflowRequest,
  type AuthoringWorkflowView,
  ContractDecodeError,
  decodeOpaqueId,
  type StartAuthoringWorkflowRequest,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlAuthoringWorkflowStore, type PostgreSqlClient } from "@clockgrove/persistence";
import {
  admitNativeAuthoringWorkflow,
  type HandAuthoredRequest,
  runNativeAuthoringWorkflow,
} from "./authoring-workflow-effects.js";
import { now as runtimeNow } from "./clock.js";
import { assertWorldCommandContext } from "./world-commands.js";

export async function startAuthoringWorkflow(
  storeClient: PostgreSqlClient,
  effectsClient: PostgreSqlClient,
  membership: WorldAuthorizationPort,
  input: StartAuthoringWorkflowRequest,
  author: TrustedExecutionContext,
  delivery?: {
    mode: "start" | "resume" | "archive";
    dispatch: (request: AuthoringWorkflowRequest, release: boolean) => Promise<string>;
  },
): Promise<AuthoringWorkflowView & { providerStatus?: string }> {
  assertWorldCommandContext(author, input, "runtime:world-author");
  // Workflow revisions persist as PostgreSQL bigint; reserve its full positive range.
  decodeForkRequest({
    version: 1,
    tenantId: input.tenantId,
    worldId: input.worldId,
    parentTimelineId: input.timelineId,
    forkRequestId: `${input.applicationRunId}:9223372036854775807:preview_creating`,
  });
  let changeset: unknown;
  try {
    changeset = decodeCanonicalNode(input.changeset as never);
  } catch {
    throw new ContractDecodeError("changeset", "invalid canonical node");
  }
  const source = (changeset as { source?: { kind?: unknown; authorRef?: unknown } })?.source;
  if (source?.kind !== "hand-authored" || source.authorRef !== author.principalId)
    throw new AuthorizationRefusedError("changeset author mismatch");
  const authorization = {
    tenantId: input.tenantId,
    principalId: decodeOpaqueId(`system:world:${input.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  const store = new PostgreSqlAuthoringWorkflowStore(storeClient);
  const key = { tenantId: input.tenantId, applicationRunId: input.applicationRunId };
  let existing;
  try {
    existing = await store.read(authorization, key);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "authoring workflow not found") throw error;
  }
  // A retry binds the admitted bytes before compiling against live heads that may have advanced.
  if (existing) {
    const request = existing.request as HandAuthoredRequest;
    const equal = (a: unknown, b: unknown) =>
      new TextDecoder().decode(canonicalBytes(a)) === new TextDecoder().decode(canonicalBytes(b));
    if (
      existing.worldId !== input.worldId ||
      existing.timelineId !== input.timelineId ||
      request.source !== "hand-authored" ||
      (request.delivery === "durable") !== !!delivery ||
      request.spaceId !== input.spaceId ||
      request.authorPrincipalId !== author.principalId ||
      !equal(request.changeset, changeset)
    )
      throw new AuthorizationRefusedError("workflow request identity conflict");
  } else {
    if (delivery && delivery.mode !== "start")
      throw new AuthorizationRefusedError("workflow not admitted");
    try {
      await admitNativeAuthoringWorkflow(
        store,
        effectsClient,
        authorization,
        input.applicationRunId,
        author,
        input,
        changeset,
        BigInt(runtimeNow()),
        false,
        !!delivery,
      );
    } catch (error) {
      if (error instanceof TypeError && error.message === "invalid hand-authored changeset")
        throw new ContractDecodeError("changeset", "invalid hand-authored changeset");
      if (
        error instanceof Error &&
        ["authoring workflow request identity conflict", "authoring workflow not found"].includes(
          error.message,
        )
      )
        throw new AuthorizationRefusedError("workflow request identity conflict");
      throw error;
    }
  }
  if (delivery) {
    const { changeset: _, ...envelope } = input;
    const { applicationRunId: _run, ...scope } = envelope;
    if (delivery.mode === "archive") {
      const snapshot = existing?.snapshot;
      const branch = snapshot?.evidence.branchTimelineId;
      if (snapshot?.state !== "preview_ready" || !branch)
        throw new AuthorizationRefusedError("completed preview required");
      await store.archiveBranch(authorization, key, branch);
      return { ...scope, snapshot, providerStatus: "archived" };
    }
    const providerStatus = await delivery.dispatch(
      envelope,
      existing?.snapshot.state === "preview_applying",
    );
    const { snapshot } = await store.read(authorization, key);
    return { ...scope, snapshot, providerStatus };
  }
  const snapshot = await runNativeAuthoringWorkflow(
    { ...key, worldId: input.worldId },
    {
      store,
      client: effectsClient,
      membership,
      stopAtPreviewReady: true,
      now: () => BigInt(runtimeNow()),
    },
  );
  return {
    version: 1,
    tenantId: input.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    spaceId: input.spaceId,
    snapshot,
  };
}
