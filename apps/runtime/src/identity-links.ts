// Identity linking (issue 669): a game links a second issuer's identity to a principal that already
// exists, so a game changing provider keeps its people. The bearer token authenticates as usual and
// must hold the game's `runtime:identity-link` grant in the world the body names; the second token in
// the body is checked by the same trusted issuers with no link required. Neither token is logged or
// stored: only the linked (issuer, subject), who linked it and when.

import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  IDENTITY_LINK_GRANT,
  type IdentityLinkPort,
  type RuntimeAuthorizationResult,
  type RuntimeLogOutcome,
  TokenRefusedError,
} from "@clockgrove/application";
import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";

import { isGuestToken } from "./guest-shared.js";
import type { TrustedRuntimeRequestAuthenticator } from "./trusted-composition.js";
import { type IssuedToken, MAX_TOKEN_BYTES } from "./trusted-issuers.js";

/** Engineering bound: the scope and `token` around the largest token the issuers would read. */
const MAX_BODY_BYTES = MAX_TOKEN_BYTES + 1024;

const BODY_KEYS = ["spaceId", "tenantId", "timelineId", "token", "worldId"].join();

class InvalidLinkBody extends Error {
  constructor(readonly status: 400 | 413) {
    super("identity link body");
  }
}

const NO_STORE = { "cache-control": "no-store" };

function answer(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/** A reader or issuer that cannot answer (the database down, say): a closed 503, never a throw. */
function unavailable(note: { outcome?: RuntimeLogOutcome }): Response {
  note.outcome = "unavailable";
  return answer(503, { error: "identity_links_unavailable" });
}

/**
 * `POST IDENTITY_LINK_ROUTE`. A bearer refusal is thrown as the `AuthenticationRefusedError` it is,
 * for the caller's ordinary 401; every other answer, an outage included, is made here.
 *
 * The new identity is linked to the bearer's own principal, never to one the body names: the route
 * is a person's, holding the game's grant, linking a second identity of their own. A game's service
 * Caller is refused as the bearer, and a service issuer's token is never linked to a person.
 */
export async function identityLink(
  request: Request,
  authenticator: TrustedRuntimeRequestAuthenticator,
  links: IdentityLinkPort | undefined,
  note: { authorization: RuntimeAuthorizationResult; outcome?: RuntimeLogOutcome },
  readBody: (max: number) => Promise<string | undefined>,
): Promise<Response> {
  let credential = "";
  let identified: Awaited<ReturnType<TrustedRuntimeRequestAuthenticator["identifyWith"]>>;
  try {
    identified = await authenticator.identifyWith(request, async () => {
      const text = await readBody(MAX_BODY_BYTES);
      if (text === undefined) throw new InvalidLinkBody(413);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new InvalidLinkBody(400);
      }
      if (
        typeof body !== "object" ||
        body === null ||
        Array.isArray(body) ||
        Object.keys(body).sort().join() !== BODY_KEYS ||
        typeof (body as { token: unknown }).token !== "string"
      )
        throw new InvalidLinkBody(400);
      credential = (body as { token: string }).token;
      return body;
    });
  } catch (error) {
    if (error instanceof AuthenticationRefusedError) throw error;
    if (!(error instanceof InvalidLinkBody) && !(error instanceof ContractDecodeError))
      return unavailable(note);
    note.outcome = "refused";
    return answer(error instanceof InvalidLinkBody ? error.status : 400, {
      error: "invalid_identity_link_request",
    });
  }
  // The game's authority: the bearer's membership of the named world holds the link grant. A ban
  // refuses as 401 `membership-banned`, thrown for the caller's ordinary 401.
  try {
    await authenticator.authorize(
      identified,
      {
        requestId: crypto.randomUUID(),
        correlationId: decodeOpaqueId(
          identified.correlationHeader ?? crypto.randomUUID(),
          "CorrelationId",
        ),
      },
      IDENTITY_LINK_GRANT,
    );
  } catch (error) {
    if (error instanceof AuthenticationRefusedError) throw error;
    if (!(error instanceof AuthorizationRefusedError)) return unavailable(note);
    note.authorization = "denied";
    note.outcome = "refused";
    return answer(403, { error: "authorization_refused" });
  }
  if (identified.identity.callerKind === "service") {
    note.authorization = "denied";
    note.outcome = "refused";
    return answer(403, { error: "authorization_refused" });
  }
  note.authorization = "authorized";
  if (links === undefined) return unavailable(note);
  // Who linked: the bearer's own (issuer, subject), read from the token that authenticated above.
  let linker: { issuer: string; subject: string };
  try {
    const bearer = await authenticator.verifyToken(
      (request.headers.get("authorization") ?? "").slice("Bearer ".length),
    );
    linker = { issuer: bearer.issuer, subject: bearer.subject };
  } catch (error) {
    if (error instanceof AuthenticationRefusedError) throw error;
    return unavailable(note);
  }
  let token: IssuedToken;
  try {
    token = await authenticator.verifyToken(credential);
  } catch (error) {
    if (!(error instanceof TokenRefusedError)) return unavailable(note);
    note.outcome = "refused";
    return answer(401, { error: "link_token_refused", reason: error.reason });
  }
  if (token.callerKind === "service") {
    note.outcome = "refused";
    return answer(403, { error: "identity_link_service_token" });
  }
  // A world guest's token is admitted only as that guest, never linked to a member's principal.
  if (isGuestToken(token)) {
    note.outcome = "refused";
    return answer(403, { error: "identity_link_guest_token" });
  }
  let linked: "linked" | "taken";
  try {
    linked = await links.linkIdentity(token.issuer, token.subject, identified.principalId, linker);
  } catch {
    return unavailable(note);
  }
  if (linked === "taken") {
    note.outcome = "conflict";
    return answer(409, { error: "identity_already_linked" });
  }
  note.outcome = "committed";
  return answer(201, { linked: true });
}
