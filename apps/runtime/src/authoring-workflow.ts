import type { AuthoringWorkflowEvent, RuntimeAuthorizationContext } from "@clockgrove/application";
import type { AuthoringWorkflowKey } from "@clockgrove/persistence";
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
