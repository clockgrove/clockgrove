// Internal MCP action receipts and public pass exchange use the same visitor identity.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { type GuestActionStep, type VisitorSql } from "./guest-actions.js";
import {
  body,
  type GuestTransfers,
  guestWorld,
  isGuestRoute,
  openGuestIssuer,
  viewerId,
} from "./guest-shared.js";
import { openGuestPasses } from "./living-guests.js";
import {
  authoredSensitiveValues,
  SENSITIVE_TEXT_STATUS,
  screenSensitiveText,
  sensitiveTextRefusal,
} from "./sensitive-text.js";

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });
// Bound a concurrent caller's wait to the guest long-poll window.
const MAX_WAIT_MS = 30_000;
// A kept tool answer holds a whole observation (look, perceptions, speech), not one small action.
const MAX_ANSWER = 1024 * 1024;
const fingerprint = (text: string) => sha256Hex(new TextEncoder().encode(text));

/** A keyed action's stored identity: a digest of its request, so no text a guest sent is kept. */
const actionDigest = fingerprint;

// A takeover needs the original envelope (including its command id and revision). The
// request digest has already matched before we put the retrying player's words back.
function attemptEnvelope(bytes: string, retry?: string) {
  if (!bytes.includes("visitor.referee")) return bytes;
  const envelope = JSON.parse(bytes);
  const command = decodeCanonicalNode(envelope.command) as {
    type: string;
    payload: { action: string | null };
  };
  if (command.type !== "visitor.referee") return bytes;
  const args = retry === undefined ? undefined : JSON.parse(retry);
  const action = args?.text ?? args?.words ?? args?.action?.text ?? null;
  if (retry !== undefined && typeof action !== "string") return "";
  return JSON.stringify({
    ...envelope,
    command: encodeCanonicalNode({ ...command, payload: { ...command.payload, action } }),
  });
}

export type VisitorBindings = GuestTransfers & {
  onGuestAction?: (step: "claim" | "bytes" | "check" | "answer" | "wait", key: string) => unknown;
};
export function visitorRequests(
  db: VisitorSql,
  now: () => number,
  authority: ReturnType<typeof openGuestIssuer>,
  options: VisitorBindings,
  visitorLedger: Parameters<typeof openGuestIssuer>[0]["ledger"],
  definition: unknown,
) {
  const { guest, guestScope, tokenScope } = authority;
  const { verifier, fetch } = authority.bind();
  const store = openGuestPasses(db, (run) => db.transaction(() => run(now())));
  const { issuePass, carryOn, claimPass, retirePasses } = authority.transfers(store, options);
  let authored: ReadonlySet<string> | undefined;
  const authoredValues = () => {
    authored ??= authoredSensitiveValues(definition);
    return authored;
  };
  const waiters = new Map<string, Set<() => void>>();

  function notify(key: string) {
    const wakes = waiters.get(key);
    waiters.delete(key);
    for (const wake of wakes ?? []) wake();
  }
  function waitForAction(key: string, ms: number) {
    return new Promise<void>((resolve) => {
      const wakes = waiters.get(key) ?? new Set();
      waiters.set(key, wakes);
      const wake = () => {
        clearTimeout(timer);
        wakes.delete(wake);
        if (!wakes.size && waiters.get(key) === wakes) waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      wakes.add(wake);
    });
  }
  // Same UTF-8 input as clockgrove.media_world_digest.
  const playDigest = (worldId: string, tenant = guestScope().tenantId) =>
    fingerprint(`${tenant}\0${worldId}`);

  return {
    verifier,
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path === "/internal/retire-worlds" && request.method === "POST") {
        const digests: unknown = await request.json();
        if (
          !Array.isArray(digests) ||
          !digests.every((d) => typeof d === "string" && /^[a-f0-9]{64}$/u.test(d))
        )
          return json({ error: "invalid-body" }, 400);
        const retired = new Set(digests);
        await visitorLedger.retireActions(digests);
        retirePasses((world) => retired.has(playDigest(world.worldId, world.tenantId)));
        return new Response(null, { status: 204 });
      }
      if (
        (path === "/internal/guest-actions" || path === "/internal/member-actions") &&
        request.method === "POST"
      ) {
        let value: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse((await body(request, MAX_ANSWER)) ?? "");
          if (parsed && typeof parsed === "object") value = parsed as Record<string, unknown>;
        } catch {}
        let owner: string;
        let destination: string;
        let tenant: string;
        if (path === "/internal/member-actions") {
          // Internal binding only. MCP has authenticated the principal and checked the destination.
          const scope = guestWorld(value.scope);
          if (!scope || typeof value.member !== "string")
            return json({ error: "invalid-body" }, 400);
          destination = scope.worldId;
          tenant = scope.tenantId ?? guestScope().tenantId;
          owner = fingerprint(
            JSON.stringify(["member", value.member, tenant, scope.worldId, scope.timelineId]),
          );
        } else {
          const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
          const verified = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
          if (!verified || verified.callerKind === "service" || verified.issuer !== guest.issuer)
            return json({ error: "invalid-token" }, 401);
          // A key belongs to the guest in the world their token plays in: the same key in another world is
          // another act, and neither its answer nor its kept bytes cross over.
          const { tenantId, worldId, timelineId } = tokenScope(verified);
          destination = worldId;
          tenant = tenantId;
          owner = fingerprint(
            JSON.stringify([await viewerId(verified), tenantId, worldId, timelineId]),
          );
        }
        const { key, request: sent, step, holder, bytes, listener, replaces, answer } = value;
        if (
          typeof key !== "string" ||
          key.length < 1 ||
          key.length > 64 ||
          typeof sent !== "string" ||
          [holder, bytes, listener, replaces, answer].some(
            (kept) => kept !== undefined && typeof kept !== "string",
          )
        )
          return json({ error: "invalid-body" }, 400);
        const sensitive = await screenSensitiveText([key], authoredValues);
        if (sensitive) return json(sensitiveTextRefusal(sensitive), SENSITIVE_TEXT_STATUS);
        const asked = actionDigest(sent);
        const digest = playDigest(destination, tenant);
        const at = (step: GuestActionStep) =>
          visitorLedger.guestAction(`${digest}:${owner}`, key, asked, step);
        const wake = `guest-action\n${owner}\n${key}`;
        const hook = options.onGuestAction ?? (() => undefined);
        if (step === "claim") {
          await options.registerPlay?.(destination, tenant);
          const claim = crypto.randomUUID();
          const state = await at({ claim });
          if (state.state !== "run") return json(state);
          await hook("claim", key);
          // A takeover changes the holder but keeps the original operation until the key expires.
          const operation = fingerprint(JSON.stringify([owner, key, asked, state.createdAt]));
          return json({
            ...state,
            ...(state.bytes && { bytes: attemptEnvelope(state.bytes, sent) }),
            holder: claim,
            operation,
          });
        }
        if (step === "bytes" && typeof holder === "string" && typeof bytes === "string") {
          const state = await at({
            holder,
            bytes: attemptEnvelope(bytes),
            ...(typeof listener === "string" && { listener }),
            ...(typeof replaces === "string" && { replaces }),
          });
          await hook("bytes", key);
          return json(state);
        }
        if (step === "check" && typeof holder === "string") {
          // Just before the holder observes: it reads nothing unless it still holds its claim.
          await hook("check", key);
          return json(await at({ check: holder }));
        }
        if (step === "answer" && typeof answer === "string") {
          await hook("answer", key);
          const state = await at({ answer });
          notify(wake);
          return json(state);
        }
        if ((step === "release" || step === "held") && typeof holder === "string") {
          const state = await at({ release: holder, held: step === "held" });
          notify(wake);
          return json(state);
        }
        if (step === "wait") {
          // Another call runs the key: wait for its answer, up to the longest perceptions wait.
          await hook("wait", key);
          const deadline = now() + MAX_WAIT_MS;
          for (;;) {
            const state = await at({});
            const left = deadline - now();
            if (state.state !== "running" || left <= 0) return json(state);
            // Woken when this handler keeps or releases it; a claim kept elsewhere is checked often.
            await waitForAction(wake, Math.min(left, 250));
          }
        }
        return json({ error: "invalid-body" }, 400);
      }

      if (path === "/internal/member-pass" && request.method === "POST")
        return claimPass(request, verifier);
      if (isGuestRoute(path)) return fetch(request);
      if (path === "/v1/guests/passes") return issuePass(request, verifier);
      if (path === "/v1/guests/carry-on") {
        if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
        if (request.headers.has("authorization"))
          return json({ error: "carry-on-takes-no-credential" }, 400);
        return carryOn(request, verifier);
      }
      return json({ error: "not_found" }, 404);
    },
  };
}
