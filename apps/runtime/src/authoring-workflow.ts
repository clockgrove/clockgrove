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
  let event: AuthoringWorkflowEvent;
  switch (current.state) {
    case "requested":
      event = { type: "start", source: "hand-authored" };
      break;
    case "compiling": {
      const input = record.request;
      if (input === null || typeof input !== "object" || Array.isArray(input))
        throw new TypeError("hand-authored request required");
      const request = input as Record<string, unknown>;
      if (
        request.source !== "hand-authored" ||
        typeof request.changesetHash !== "string" ||
        request.changesetHash.length === 0 ||
        typeof request.needsAnswers !== "boolean"
      )
        throw new TypeError("hand-authored request required");
      event = {
        type: "compiled",
        changesetHash: request.changesetHash,
        needsAnswers: request.needsAnswers,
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
  return store.transition(
    authorization,
    key,
    `${key.applicationRunId}:${current.revision}:${current.state}`,
    current.revision,
    event,
    now,
  );
}
