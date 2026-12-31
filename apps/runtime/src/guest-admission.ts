import {
  AuthenticationRefusedError,
  type IdentityLinkPort,
  type RuntimeAuthorizationResult,
  type RuntimeLogOutcome,
  TokenRefusedError,
  type VerifiedToken,
} from "@clockgrove/application";
import { SCOPE_KEYS, verifiedGuestScope } from "./guest-shared.js";
import type { TrustedRuntimeRequestAuthenticator } from "./trusted-composition.js";

const MAX_BODY_BYTES = 2048;
function answer(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/**
 * `POST GUEST_JOIN_ROUTE`: the bearer identifies a member or a guest, the body the scope asked
 * for. A refused token is thrown for the caller's ordinary 401.
 */
export async function guestJoin(
  request: Request,
  authenticator: TrustedRuntimeRequestAuthenticator,
  links: IdentityLinkPort | undefined,
  note: { authorization: RuntimeAuthorizationResult; outcome?: RuntimeLogOutcome },
  readBody: (max: number) => Promise<string | undefined>,
  readMetadata: typeof import("./routes/requests.js").readMetadata,
): Promise<Response> {
  const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer === undefined) throw new TokenRefusedError("malformed-token");
  let token: VerifiedToken;
  try {
    token = await authenticator.verifyToken(bearer);
  } catch (error) {
    if (error instanceof AuthenticationRefusedError) throw error;
    note.outcome = "unavailable";
    return answer(503, { error: "guests_unavailable" });
  }
  const scope = verifiedGuestScope(token);
  let body: unknown;
  try {
    const text = await readBody(MAX_BODY_BYTES);
    if (text === undefined) {
      note.outcome = "refused";
      return answer(413, { error: "request_too_large" });
    }
    body = JSON.parse(text);
  } catch {}
  const named = body as Record<string, unknown> | null | undefined;
  const privateEntry = named?.privateEntry === true;
  if (
    typeof named !== "object" ||
    named === null ||
    Object.keys(named)
      .filter((key) => !privateEntry || key !== "privateEntry")
      .sort()
      .join() !== SCOPE_KEYS.join() ||
    (scope !== undefined &&
      SCOPE_KEYS.some((key) => named[key] !== scope[key as keyof typeof scope]))
  ) {
    note.outcome = "refused";
    return answer(400, { error: "invalid_guest_join_request" });
  }
  if (!scope) {
    // An account already has a membership. Never admit it as another, guest principal.
    const identified = await authenticator.identifyWith(request, async () => named);
    const visitor = await authenticator.authorize(
      identified,
      readMetadata(identified.correlationHeader),
      "runtime:world-command",
      "command",
    );
    if (visitor.callerKind !== "person" || !visitor.personaId || !visitor.worldMembershipId) {
      note.authorization = "denied";
      note.outcome = "refused";
      return answer(403, { error: "not_a_visitor" });
    }
    note.authorization = "authorized";
    note.outcome = "read";
    return answer(200, { principalId: visitor.principalId, personaId: visitor.personaId });
  }
  note.authorization = "authorized";
  if (links?.admitGuest === undefined) {
    note.outcome = "unavailable";
    return answer(503, { error: "guests_unavailable" });
  }
  let admitted: Awaited<ReturnType<NonNullable<IdentityLinkPort["admitGuest"]>>>;
  try {
    admitted = await links.admitGuest(token.issuer, token.subject, {
      privateEntry,
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
    });
  } catch {
    if (await authenticator.worldGone(token)) throw new TokenRefusedError("world-gone");
    note.outcome = "unavailable";
    return answer(503, { error: "guests_unavailable" });
  }
  if (admitted === "guest-signed-in") throw new TokenRefusedError(admitted);
  if (admitted === "not-shared") {
    if (await authenticator.worldGone(token)) throw new TokenRefusedError("world-gone");
    note.authorization = "denied";
    note.outcome = "refused";
    return answer(403, {
      error: "guests-not-shared",
      reason: "This world does not let guests join its shared space.",
    });
  }
  if (admitted === "world-full") {
    note.outcome = "conflict";
    return answer(409, { error: "world-full" });
  }
  note.outcome = "committed";
  return answer(200, { principalId: admitted.principalId, personaId: admitted.personaId });
}
