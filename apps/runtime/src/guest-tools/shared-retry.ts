import { decodeCanonicalNode } from "@clockgrove/contracts";
import { jwtVerify } from "jose";
import { nowDate } from "../clock.js";
import { type Fields, message, text } from "./schema.js";
import {
  defineSharedTool,
  encoder,
  RETRY_TYPE,
  retrySubject,
  type SharedPlay,
  SharedRefusal,
} from "./shared-play.js";

/** The commands a guest's tools build, and so the only ones `shared_retry` resubmits. */
const RETRYABLE = new Set([
  "visitor.join",
  "visitor.move",
  "visitor.say",
  "visitor.whisper",
  "visitor.emote",
  "visitor.referee",
]);
const SCOPE_KEYS = ["tenantId", "worldId", "timelineId", "spaceId"] as const;
const INVALID_RETRY = { ok: false, status: 422, error: "invalid-retry" };

/**
 * Resubmits a pending command's exact bytes; the runtime answers a decided one from its receipt.
 * Only a command one of these tools builds, for this guest in its own shared space, is resent:
 * any other bytes (another visitor's, another scope's, a command type no tool sends) are refused.
 */
async function retry(shared: SharedPlay, token: string, retry: string) {
  const scope = await shared.scopeOf(token);
  let bytes: string;
  let listener: string | undefined;
  let envelope: Fields | undefined;
  let sent: Fields | undefined;
  try {
    if (!shared.retrySecret) throw new SharedRefusal(INVALID_RETRY);
    const { payload } = await jwtVerify(retry, encoder.encode(shared.retrySecret), {
      algorithms: ["HS256"],
      typ: RETRY_TYPE,
      subject: retrySubject(token),
      requiredClaims: ["exp"],
      currentDate: nowDate(),
    });
    if (typeof payload.bytes !== "string") throw new SharedRefusal(INVALID_RETRY);
    bytes = payload.bytes;
    if (typeof payload.listener === "string") listener = payload.listener;
    envelope = message(JSON.parse(bytes));
    sent = message(decodeCanonicalNode(envelope?.command));
  } catch {
    throw new SharedRefusal(INVALID_RETRY);
  }
  const context = await shared.observe("/v1/runtime/visitors/context", token, scope);
  const attribution = message(sent?.attribution);
  const target = message(sent?.target);
  if (
    envelope?.requireVisitorIdentity !== true ||
    SCOPE_KEYS.some((key) => envelope[key] !== scope[key]) ||
    (sent?.type === "visitor.whisper" && !listener) ||
    !RETRYABLE.has(String(sent?.type)) ||
    target?.worldId !== scope.worldId ||
    attribution?.personaId !== context.personaId ||
    attribution?.effectiveActorId !== context.personaId ||
    attribution?.worldMembershipId !== context.worldMembershipId
  )
    throw new SharedRefusal(INVALID_RETRY);
  return shared.observed(
    token,
    scope,
    await shared.submit(token, bytes, listener),
    sent?.type,
    message(sent?.payload),
    listener,
  );
}

defineSharedTool({
  name: "shared_retry",
  description:
    "Ask again about an action whose outcome was pending (the world had not answered), passing the retry it returned. The world applies it at most once.",
  properties: { token: text, retry: text },
  run: (shared, { token, retry: signed }) => retry(shared, token!, signed!),
});
