import {
  type AuthoringWorkflowEvent,
  type AuthoringWorkflowSnapshot,
  isAuthoringWorkflowTerminal,
  type RuntimeAuthorizationContext,
  transitionAuthoringWorkflow,
} from "@clockgrove/application";
import type { AuthoringWorkflowKey, AuthoringWorkflowRecord } from "@clockgrove/persistence";
import { PostgreSqlAuthoringWorkflowStore } from "@clockgrove/persistence";

/** Resume the hand-authored prelude. Preview and promotion are owned by the effect coordinator. */
export async function resumeAuthoringPrelude(
  store: PostgreSqlAuthoringWorkflowStore,
  authorization: RuntimeAuthorizationContext,
  key: AuthoringWorkflowKey,
  now: bigint,
) {
  const record = await store.read(authorization, key);
  const current = record.snapshot;
  const pending = await store.pendingEvents(authorization, key);
  const cancellation = pending.find(
    (value) =>
      value !== null && typeof value === "object" && "type" in value && value.type === "cancel",
  ) as Extract<AuthoringWorkflowEvent, { type: "cancel" }> | undefined;
  let event: AuthoringWorkflowEvent;
  if (cancellation && ["requested", "compiling", "clarification_wait"].includes(current.state)) {
    event = cancellation;
  } else {
    const input = record.request;
    const request =
      input !== null && typeof input === "object" && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : undefined;
    const valid =
      request?.source === "hand-authored" &&
      typeof request.changesetHash === "string" &&
      request.changesetHash.length > 0 &&
      typeof request.needsAnswers === "boolean";
    switch (current.state) {
      case "requested":
        event = valid
          ? { type: "start", source: "hand-authored" }
          : { type: "fail", reasonCode: "invalid-hand-authored-request" };
        break;
      case "compiling": {
        if (!valid || !request) {
          event = { type: "fail", reasonCode: "invalid-hand-authored-request" };
          break;
        }
        event = {
          type: "compiled",
          changesetHash: request.changesetHash as string,
          needsAnswers: request.needsAnswers as boolean,
        };
        break;
      }
      case "clarification_wait": {
        if (current.waitExpiresAt !== undefined && now >= current.waitExpiresAt) {
          event = { type: "expire" };
          break;
        }
        const pending = await store.pendingEvents(authorization, key);
        if (pending.length === 0) return current;
        // The store admits only authorized, state-matching events and rechecks them at transition.
        event = pending[0] as Extract<AuthoringWorkflowEvent, { type: "answers" }>;
        break;
      }
      default:
        return current;
    }
  }
  return store.transition(
    authorization,
    key,
    `${key.applicationRunId}:${current.revision}:${current.state}`,
    current.revision,
    event,
    now,
  );
}

/** Native effect owner: every operation must reuse the supplied durable step identity. */
export interface AuthoringWorkflowEffects {
  compile?(
    stepId: string,
  ): Promise<Extract<AuthoringWorkflowEvent, { type: "compiled" | "reject" }>>;

  validate(
    stepId: string,
    snapshot: AuthoringWorkflowSnapshot,
  ): Promise<Extract<AuthoringWorkflowEvent, { type: "validated" | "reject" }>>;
  fork(stepId: string): Promise<Extract<AuthoringWorkflowEvent, { type: "preview_created" }>>;
  recoverFork(
    stepId: string,
  ): Promise<Extract<AuthoringWorkflowEvent, { type: "preview_created" }> | undefined>;
  apply(
    stepId: string,
    snapshot: AuthoringWorkflowSnapshot,
  ): Promise<Extract<AuthoringWorkflowEvent, { type: "preview_applied" | "fail" }>>;
  compare(
    stepId: string,
    snapshot: AuthoringWorkflowSnapshot,
  ): Promise<Extract<AuthoringWorkflowEvent, { type: "comparison_ready" }>>;
  rebase(
    stepId: string,
    snapshot: AuthoringWorkflowSnapshot,
  ): Promise<Extract<AuthoringWorkflowEvent, { type: "rebased" | "fail" }>>;
  promote(
    stepId: string,
    snapshot: AuthoringWorkflowSnapshot,
  ): Promise<Extract<AuthoringWorkflowEvent, { type: "promoted" | "fail" }>>;
  reconcilePromotion(
    snapshot: AuthoringWorkflowSnapshot,
  ): Promise<NonNullable<Extract<AuthoringWorkflowEvent, { type: "cancel" }>["promotion"]>>;
  archive(snapshot: AuthoringWorkflowSnapshot): Promise<void>;
}

/** One bounded step, serialized against event admission. Effects use a separate connection:
 * a lost acknowledgement leaves the same state and step identity for receipt recovery. */
export async function resumeAuthoringWorkflow(
  store: PostgreSqlAuthoringWorkflowStore,
  authorization: RuntimeAuthorizationContext,
  key: AuthoringWorkflowKey,
  clock: bigint | (() => bigint),
  effects?:
    | AuthoringWorkflowEffects
    | ((
        record: AuthoringWorkflowRecord,
        scoped: PostgreSqlAuthoringWorkflowStore,
      ) => Promise<AuthoringWorkflowEffects>),
  stopAtPreviewReady = false,
): Promise<AuthoringWorkflowSnapshot> {
  let resolvedEffects: AuthoringWorkflowEffects | undefined;
  const owner = () => {
    if (!effects) throw new Error("authoring native effect owner required");
    return resolvedEffects ?? (effects as AuthoringWorkflowEffects);
  };
  return store.withWorkflowLock(authorization, key, async (scoped, record) => {
    // A queued invocation must sample time after earlier steps have committed.
    const now = typeof clock === "function" ? clock() : clock;
    let current = record.snapshot;
    if (
      isAuthoringWorkflowTerminal(current.state) ||
      (stopAtPreviewReady && current.state === "preview_ready")
    )
      return current;
    resolvedEffects = typeof effects === "function" ? await effects(record, scoped) : effects;
    let stepId = `${key.applicationRunId}:${current.revision}:${current.state}`;
    const pending = (await scoped.pendingEvents(
      authorization,
      key,
    )) as readonly AuthoringWorkflowEvent[];
    const cancellation = pending.find((event) => event.type === "cancel");
    let event: AuthoringWorkflowEvent;
    if (cancellation?.type === "cancel") {
      if (current.state === "preview_creating") {
        // Recover the stable fork receipt before cancellation can hide its branch.
        const recovered = await owner().recoverFork(stepId);
        if (recovered) {
          const created = transitionAuthoringWorkflow(current, recovered, now);
          if (created.status === "refused") {
            throw new Error(`authoring transition refused: ${created.code}`);
          }
          current = await scoped.transition(
            authorization,
            key,
            stepId,
            current.revision,
            recovered,
            now,
          );
          stepId = `${key.applicationRunId}:${current.revision}:${current.state}`;
        }
      }
      event =
        current.state === "promoting"
          ? { ...cancellation, promotion: await owner().reconcilePromotion(current) }
          : cancellation;
    } else if (
      current.state === "requested" &&
      (record.request as { source?: string } | null)?.source === "compiler" &&
      typeof (record.request as { request?: unknown }).request === "string" &&
      (record.request as { request: string }).request.trim().length > 0
    ) {
      event = { type: "start", source: "compiler" };
    } else if (
      current.state === "compiling" &&
      (record.request as { source?: string } | null)?.source === "compiler" &&
      typeof (record.request as { request?: unknown }).request === "string" &&
      (record.request as { request: string }).request.trim().length > 0
    ) {
      const compile = owner().compile;
      if (!compile) throw new Error("authoring compiler owner required");
      event = await compile.call(owner(), stepId);
    } else if (["requested", "compiling", "clarification_wait"].includes(current.state)) {
      return resumeAuthoringPrelude(scoped, authorization, key, now);
    } else if (current.state === "review_wait" || current.state === "promotion_wait") {
      if (current.waitExpiresAt !== undefined && now >= current.waitExpiresAt) {
        event = { type: "expire" };
      } else {
        const decision = pending.find(
          (value) => value.type === (current.state === "review_wait" ? "review" : "confirmation"),
        );
        if (!decision) return current;
        event = decision;
      }
    } else {
      switch (current.state) {
        case "validating":
          event = await owner().validate(stepId, current);
          break;
        case "preview_creating":
          event = await owner().fork(stepId);
          break;
        case "preview_applying":
          event = await owner().apply(stepId, current);
          break;
        case "preview_ready":
          event = await owner().compare(stepId, current);
          break;
        case "rebasing":
          event = await owner().rebase(stepId, current);
          break;
        case "promoting":
          event = await owner().promote(stepId, current);
          break;
        default:
          return current;
      }
    }
    const next = transitionAuthoringWorkflow(current, event, now);
    if (next.status === "refused") throw new Error(`authoring transition refused: ${next.code}`);
    if (isAuthoringWorkflowTerminal(next.snapshot.state) && current.evidence.branchTimelineId) {
      await owner().archive(next.snapshot);
    }
    return scoped.transition(authorization, key, stepId, current.revision, event, now);
  });
}
