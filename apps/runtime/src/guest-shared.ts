// Guests in a world's shared space (issue 1761): a world whose pack sets `sharedGuests` lets a caller
// with no account play beside its signed-in visitors. The guest's identity is a token of the world's
// own private-game guest issuer, verified by the private-game store that signed it; joining admits
// that (issuer, subject) as a distinct visitor of the live timeline. The token is never logged.

import {
  AuthenticationRefusedError,
  type IdentityLinkPort,
  type RuntimeAuthorizationResult,
  type RuntimeLogOutcome,
  TokenRefusedError,
  type VerifiedToken,
} from "@clockgrove/application";

import { decodeOpaqueId } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import type { TrustedRuntimeRequestAuthenticator } from "./trusted-composition.js";
import type { TrustedIssuerPort } from "./trusted-issuers.js";

export const GUEST_JOIN_ROUTE = "/v1/runtime/guests/join";
export const GUEST_PATH = "/v1/private-games/guest";
export const GUEST_PERCEPTIONS_ROUTE = "/v1/runtime/guests/perceptions";
export const GUEST_TALK_ROUTE = "/v1/runtime/guests/talk";

/** A principal `admit_world_guest` made: a guest of a world's shared space, with no account. */
export function isGuestPrincipal(principalId: string) {
  return principalId.startsWith("guest:");
}

type GuestScope = {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
};

/** The shared-space scope each token verified by a guest issuer was issued for. */
const guestScopes = new WeakMap<VerifiedToken, GuestScope>();

/**
 * Whether a guest issuer verified `token`. A guest identity is reserved for guest admission: it is
 * never linked to another principal.
 */
export function isGuestToken(token: object) {
  return guestScopes.has(token as VerifiedToken);
}

const SCOPE_KEYS = ["spaceId", "tenantId", "timelineId", "worldId"];
const MAX_BODY_BYTES = 2048;

const text = (value: unknown) => typeof value === "string" && value !== "";

/**
 * The world's guest issuer as a trusted issuer: `GET /v1/private-games/guest` on the world's own
 * private games answers for a token only in a world that lets guests in.
 */
export function guestIssuerPort(
  issuer: string,
  games: (request: Request) => Promise<Response>,
  origin: string,
): TrustedIssuerPort {
  return {
    issuer,
    async verify(token: string): Promise<VerifiedToken> {
      let response: Response;
      let body: Record<string, unknown>;
      try {
        response = await games(
          new Request(`${origin}${GUEST_PATH}`, { headers: { authorization: `Bearer ${token}` } }),
        );
        body = (await response.json()) as Record<string, unknown>;
      } catch {
        throw new TokenRefusedError("issuer-unavailable");
      }
      if (response.status === 401) throw new TokenRefusedError("invalid-signature");
      if (response.status === 403) throw new TokenRefusedError("unknown-issuer");
      const scope = body.scope as Record<string, unknown> | undefined;
      if (
        response.status !== 200 ||
        body.issuer !== issuer ||
        !text(body.subject) ||
        !Array.isArray(body.audience) ||
        typeof body.issuedAt !== "number" ||
        typeof body.expiresAt !== "number" ||
        !SCOPE_KEYS.every((key) => text(scope?.[key]))
      )
        throw new TokenRefusedError("issuer-unavailable");
      const verified: VerifiedToken = Object.freeze({
        issuer,
        subject: body.subject as string,
        audience: Object.freeze((body.audience as unknown[]).map(String)),
        issuedAt: body.issuedAt,
        expiresAt: body.expiresAt,
        claims: Object.freeze({}),
      });
      const { tenantId, worldId, timelineId, spaceId } = scope as GuestScope;
      guestScopes.set(verified, { tenantId, worldId, timelineId, spaceId });
      return verified;
    },
  };
}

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
  const scope = guestScopes.get(token);
  let body: unknown;
  try {
    body = JSON.parse((await readBody(MAX_BODY_BYTES)) ?? "");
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
    (scope !== undefined && SCOPE_KEYS.some((key) => named[key] !== scope[key as keyof GuestScope]))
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
    note.outcome = "unavailable";
    return answer(503, { error: "guests_unavailable" });
  }
  if (admitted === "not-shared") {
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

export type PassConnection = <T>(run: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;

/** Read as the verified guest, without admitting or returning them to play. */
export async function playerStay(
  connect: PassConnection | undefined,
  guest: { issuer: string; subject: string },
  scope: { tenantId: string; worldId: string; timelineId: string; spaceId: string | undefined },
) {
  if (!connect || !scope.spaceId) return undefined;
  const { tenantId, worldId, timelineId, spaceId } = scope;
  // Match admit_world_guest without creating or renewing membership.
  const principal =
    "guest:" + sha256Hex(new TextEncoder().encode(guest.issuer + "\n" + guest.subject));
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(principal, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const query = (sql: string, values: unknown[]) =>
    connect((client) =>
      withClientTransaction(client, { authorization }, () => client.query(sql, values)),
    );
  const { rows } = await query("SELECT * FROM clockgrove.player_stay($1,$2,$3,$4)", [
    tenantId,
    worldId,
    timelineId,
    spaceId,
  ]);
  const current = rows[0] as { id: string; stay: string } | undefined;
  if (!current) return undefined;
  return {
    stay: current.stay,
    record: () =>
      query(
        `INSERT INTO clockgrove.living_reports
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,persona_id,operation,receipt,has_words)
    VALUES ($1,$2,$3,$4,$5,gen_random_uuid(),$6,'carried-on','{}',false)`,
        [tenantId, worldId, timelineId, spaceId, principal, current.id],
      ),
  };
}
