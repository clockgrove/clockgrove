// Identity linking (issue 669): a person signed in through one trusted issuer links a second
// issuer's identity to the same principal, so a game changing provider keeps its people. The bearer
// token authenticates as usual; the second token in the body is checked by the same trusted issuers
// with no link required. Neither token is logged or stored: only the linked (issuer, subject).
import {
  type IdentityLinkPort,
  type RuntimeAuthorizationResult,
  type RuntimeLogOutcome,
  TokenRefusedError,
  type VerifiedToken,
} from "@clockgrove/application";

import type { TrustedRuntimeRequestAuthenticator } from "./trusted-composition.js";
import { MAX_TOKEN_BYTES } from "./trusted-issuers.js";

/** Engineering bound: `{"token": ...}` around the largest token the issuers would read. */
const MAX_BODY_BYTES = MAX_TOKEN_BYTES + 1024;

const NO_STORE = { "cache-control": "no-store" };

function answer(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/**
 * `POST IDENTITY_LINK_ROUTE`. A bearer refusal is thrown as the `AuthenticationRefusedError` it is,
 * for the caller's ordinary 401; every other answer is made here.
 */
export async function identityLink(
  request: Request,
  authenticator: TrustedRuntimeRequestAuthenticator,
  links: IdentityLinkPort | undefined,
  note: { authorization: RuntimeAuthorizationResult; outcome?: RuntimeLogOutcome },
  readBody: (max: number) => Promise<string | undefined>,
): Promise<Response> {
  const { principalId } = await authenticator.authenticatePrincipal(request);
  note.authorization = "authorized";
  if (links === undefined) {
    note.outcome = "unavailable";
    return answer(503, { error: "identity_links_unavailable" });
  }
  let credential: string;
  try {
    const text = await readBody(MAX_BODY_BYTES);
    if (text === undefined) {
      note.outcome = "refused";
      return answer(413, { error: "invalid_identity_link_request" });
    }
    const body: unknown = JSON.parse(text);
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).join() !== "token" ||
      typeof (body as { token: unknown }).token !== "string"
    )
      throw new SyntaxError("identity link body");
    credential = (body as { token: string }).token;
  } catch {
    note.outcome = "refused";
    return answer(400, { error: "invalid_identity_link_request" });
  }
  let token: VerifiedToken;
  try {
    token = await authenticator.verifyToken(credential);
  } catch (error) {
    if (!(error instanceof TokenRefusedError)) throw error;
    note.outcome = "refused";
    return answer(401, { error: "link_token_refused", reason: error.reason });
  }
  let linked: "linked" | "taken";
  try {
    linked = await links.linkIdentity(token.issuer, token.subject, principalId);
  } catch {
    note.outcome = "unavailable";
    return answer(503, { error: "identity_links_unavailable" });
  }
  if (linked === "taken") {
    note.outcome = "conflict";
    return answer(409, { error: "identity_already_linked" });
  }
  note.outcome = "committed";
  return answer(201, { linked: true });
}
