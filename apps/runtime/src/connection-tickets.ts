// Connection tickets (issue 669): a browser cannot set headers on a WebSocket, so a client exchanges
// its token for a short-lived ticket bound to one scope and opens the scene stream with it. The ticket
// is stateless, signed here and checked here; neither it nor the token is ever stored or logged.
import {
  type TokenAuthentication,
  TokenRefusedError,
  type VerifiedExternalIdentity,
} from "@clockgrove/application";
import {
  type BrowserScope,
  CONNECTION_TICKET_LIFETIME_MS,
  type ConnectionTicket,
  ContractDecodeError,
  decodeBrowserScope,
  decodeEngineFacts,
  decodeOpaqueId,
  exactKeys,
  nonNegativeInteger,
  record,
  string,
} from "@clockgrove/contracts";
import { errors, type JWTPayload, jwtVerify, SignJWT } from "jose";
import { now as clockNow } from "./clock.js";

const TYPE = "clockgrove-ticket+jwt";
const ISSUER = "clockgrove:connection-ticket";
const AUDIENCE = "clockgrove:scene";
/** `decodeConnectionTicket`'s bound: a ticket is refused unread above it. */
const MAX_TICKET_LENGTH = 4096;

function ticketKey(secret: string): Uint8Array {
  if (secret.length === 0) throw new Error("connection ticket signing secret required");
  return new TextEncoder().encode(secret);
}

/** Signs a ticket for one verified identity and one scope; it never outlives the identity's token. */
export async function signConnectionTicket(
  secret: string,
  claims: { readonly identity: VerifiedExternalIdentity; readonly scope: BrowserScope },
  now = clockNow(),
): Promise<ConnectionTicket> {
  const { identity, scope } = claims;
  const until = Math.min(now + CONNECTION_TICKET_LIFETIME_MS, identity.authentication.expiresAt);
  const exp = Math.floor(until / 1000);
  const ticket = await new SignJWT({
    scope: { ...scope },
    auth: { ...identity.authentication },
    facts: { ...identity.facts },
    ...(identity.callerKind === "service" ? { kind: "service" } : {}),
    ...(identity.tokenSubject === undefined ? {} : { caller: identity.tokenSubject }),
  })
    .setProtectedHeader({ alg: "HS256", typ: TYPE })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(identity.externalIdentityId)
    .setIssuedAt(Math.floor(now / 1000))
    .setJti(crypto.randomUUID())
    .setExpirationTime(exp)
    .sign(ticketKey(secret));
  return {
    ticket,
    expiresAt: exp * 1000,
    expiresInMs: Math.max(0, exp * 1000 - now),
    authenticationExpiresInMs: Math.max(0, identity.authentication.expiresAt - now),
  };
}

function decodeAuthentication(value: unknown): TokenAuthentication {
  const v = record(value, "ticket.auth");
  exactKeys(v, ["issuer", "authenticatedAt", "expiresAt"], [], "ticket.auth");
  return {
    issuer: string(v.issuer, "ticket.auth.issuer"),
    authenticatedAt: nonNegativeInteger(v.authenticatedAt, "ticket.auth.authenticatedAt"),
    expiresAt: nonNegativeInteger(v.expiresAt, "ticket.auth.expiresAt"),
  };
}

function decodeClaims(payload: JWTPayload, scope: BrowserScope): VerifiedExternalIdentity {
  exactKeys(
    payload,
    ["iss", "aud", "sub", "scope", "iat", "jti", "exp", "auth", "facts"],
    ["kind", "caller"],
    "ticket",
  );
  const claimed = decodeBrowserScope(payload.scope);
  if (
    claimed.tenantId !== scope.tenantId ||
    claimed.worldId !== scope.worldId ||
    claimed.timelineId !== scope.timelineId ||
    claimed.spaceId !== scope.spaceId
  )
    throw new ContractDecodeError("ticket.scope", "another scope");
  if (payload.kind !== undefined && payload.kind !== "service")
    throw new ContractDecodeError("ticket.kind", "service");
  return {
    externalIdentityId: decodeOpaqueId(payload.sub, "ExternalIdentityId"),
    authentication: decodeAuthentication(payload.auth),
    facts: decodeEngineFacts(payload.facts, "ticket.facts"),
    ...(payload.kind === "service" ? { callerKind: "service" as const } : {}),
    ...(payload.caller === undefined ? {} : { tokenSubject: callerOf(payload) }),
  };
}

/** The token subject a ticket was signed for; a ticket without one names no caller. */
function callerOf(payload: JWTPayload): string {
  return string(payload.caller, "ticket.caller");
}

/** The identity a ticket was signed for, when it is valid now for exactly `scope`. */
export async function verifyConnectionTicket(
  secret: string,
  ticket: string,
  scope: BrowserScope,
  now = clockNow(),
): Promise<VerifiedExternalIdentity> {
  const key = ticketKey(secret);
  if (ticket.length === 0 || ticket.length > MAX_TICKET_LENGTH)
    throw new TokenRefusedError("invalid-ticket");
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(ticket, key, {
      algorithms: ["HS256"],
      issuer: ISSUER,
      audience: AUDIENCE,
      typ: TYPE,
      requiredClaims: ["sub", "exp", "iat", "jti"],
      clockTolerance: 0,
      currentDate: new Date(now),
    }));
  } catch (error) {
    if (error instanceof errors.JWTExpired) throw new TokenRefusedError("ticket-expired");
    if (error instanceof errors.JOSEError || error instanceof TypeError)
      throw new TokenRefusedError("invalid-ticket");
    throw error;
  }
  try {
    return decodeClaims(payload, scope);
  } catch (error) {
    if (error instanceof ContractDecodeError) throw new TokenRefusedError("invalid-ticket");
    throw error;
  }
}

/**
 * The caller a ticket was signed for (its token's issuer and subject, never the Management link in
 * `sub`), when its signature, issuer, audience and expiry hold, whatever scope it names: the request
 * budget's key for a scene upgrade, the same key the token itself gets, which the scene route then
 * verifies in full against the scope it asks for. A ticket naming no token subject is refused.
 */
export async function connectionTicketCaller(
  secret: string,
  ticket: string,
  now = clockNow(),
): Promise<{ readonly issuer: string; readonly subject: string }> {
  if (ticket.length === 0 || ticket.length > MAX_TICKET_LENGTH)
    throw new TokenRefusedError("invalid-ticket");
  const { payload } = await jwtVerify(ticket, ticketKey(secret), {
    algorithms: ["HS256"],
    issuer: ISSUER,
    audience: AUDIENCE,
    typ: TYPE,
    requiredClaims: ["sub", "exp", "iat", "jti"],
    clockTolerance: 0,
    currentDate: new Date(now),
  });
  return { issuer: decodeAuthentication(payload.auth).issuer, subject: callerOf(payload) };
}
