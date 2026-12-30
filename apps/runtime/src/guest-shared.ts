import { sha256Hex } from "@clockgrove/kernel";
import { base64url, SignJWT } from "jose";
import { type GuestLedger, type Town, tokenDigest } from "./living-guests.js";

export {
  DIGEST_HEADER,
  type GuestEnvironment,
  type GuestLedger,
  type PrivateGameBucket,
  privateGameDefinitionKey,
  readGuestDefinition,
  tokenDigest,
} from "./living-guests.js";

import {
  composeIssuerPorts,
  type IdentityLinkResolver,
  type IssuedToken,
  type TrustedIssuerSetting,
  TrustedIssuers,
} from "./trusted-issuers.js";

// Guests in a world's shared space (issue 1761): a world whose pack sets `sharedGuests` lets a caller
// with no account play beside its signed-in visitors. The guest's identity is a token of the world's
// own living guest issuer; joining admits
// that (issuer, subject) as a distinct visitor of the live timeline. The token is never logged.

import {
  AuthenticationRefusedError,
  type IdentityLinkPort,
  type RuntimeAuthorizationResult,
  type RuntimeLogOutcome,
  TokenRefusedError,
  type VerifiedToken,
} from "@clockgrove/application";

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
 * issuer answers for a token only in a world that lets guests in.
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

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });
export const MAX_BODY = 8 * 1024;
const fingerprint = (text: string) => sha256Hex(new TextEncoder().encode(text));
export async function body(request: Request, limit = MAX_BODY) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(limit);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    if (length + value.length > limit) {
      await reader.cancel();
      return undefined;
    }
    bytes.set(value, length);
    length += value.length;
  }
}

export async function viewerId({ issuer, subject }: IssuedToken) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify({ issuer, subject })),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The request's JSON object, or its refusal. `{}` when the body is empty. */
export async function fieldsOf(request: Request): Promise<Record<string, unknown> | Response> {
  try {
    const text = await body(request);
    if (text === undefined) return json({ error: "request-too-large" }, 413);
    const value: unknown = JSON.parse(text || "{}");
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {}
  return json({ error: "invalid-body" }, 400);
}

export type GuestWorld = Omit<Town, "tenantId"> & { tenantId?: string };
export const guestWorld = (value: unknown): GuestWorld | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const { tenantId, worldId, timelineId, spaceId } = value as Record<string, unknown>;
  const ids = [worldId, timelineId, spaceId];
  return ids.every((id) => typeof id === "string" && id !== "" && id.length <= 256)
    ? ({
        worldId,
        timelineId,
        spaceId,
        ...(typeof tenantId === "string" && { tenantId }),
      } as GuestWorld)
    : undefined;
};

export const notShared = () =>
  json(
    {
      error: "guests-not-shared",
      reason: "This world does not let guests join its shared space.",
    },
    403,
  );

export const isGuestRoute = (path: string) =>
  [
    GUEST_PATH,
    "/internal/program-guests",
    "/internal/guest-scope",
    "/internal/guest-narrator",
  ].includes(path);
export function openGuestIssuer(options: {
  guest: { issuer: string; audience: string };
  issuers: readonly TrustedIssuerSetting[];
  keys: Readonly<Record<string, string>>;
  environment: string;
  scope: Omit<Town, "spaceId">;
  spaces: readonly string[];
  ledger: GuestLedger;
  policy: { narrator?: unknown; sharedGuests?: boolean; privateGuests?: boolean };
}) {
  const {
    ledger,
    policy: { narrator, sharedGuests, privateGuests = sharedGuests },
  } = options;
  const guestScope = () => ({
    tenantId: options.scope.tenantId,
    worldId: options.scope.worldId,
    timelineId: options.scope.timelineId,
    spaceId: options.spaces[0],
  });
  const tokenScope = ({ claims }: Pick<IssuedToken, "claims">) => ({
    ...guestScope(),
    ...guestWorld(claims.world),
  });
  const guest = { kind: "shared-key", ...options.guest } as const;
  // The guest issuer's name is reserved: a configured issuer of that name is not trusted here.
  const issuers = [...options.issuers.filter(({ issuer }) => issuer !== guest.issuer), guest];
  const keys = { ...options.keys, [guest.issuer]: ledger.key };
  // A local guest can resume over a long campaign without a refresh service.
  // `world` names the private world the token plays in; what its guest may do there is the world's
  // own record, so the claim grants nothing.
  const mintGuest = (subject: string = crypto.randomUUID(), world?: GuestWorld) =>
    new SignJWT(world ? { world } : {})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(guest.issuer)
      .setAudience(guest.audience)
      .setSubject(subject)
      // One visitor can hold several tokens (issue 2087): each is its own, even two in one second.
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime("365d")
      .sign(base64url.decode(ledger.key));
  /**
   * `/v1/private-games/guest`: a guest identity for the world's shared space, when it lets guests in.
   * A `POST` with a guest's own token and a private `world` answers a token of theirs for that world.
   */
  async function sharedGuest(request: Request, verifier: TrustedIssuers): Promise<Response> {
    if (request.method !== "POST" && request.method !== "GET")
      return json({ error: "method-not-allowed" }, 405);
    if (!sharedGuests && !privateGuests) return notShared();
    const auth = request.headers.get("authorization");
    const minting = request.method === "POST";
    if (minting && auth === null)
      return json(
        { token: await mintGuest(), scope: guestScope(), narrator: narrator ?? null },
        201,
      );
    const bearer = /^Bearer (\S+)$/iu.exec(auth ?? "")?.[1];
    const verified = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
    if (!verified || verified.callerKind === "service" || verified.issuer !== guest.issuer)
      return json({ error: "invalid-token" }, 401);
    const { issuer, subject, audience, issuedAt, expiresAt } = verified;
    if (minting) {
      const fields = await fieldsOf(request);
      if (fields instanceof Response) return fields;
      const world = guestWorld(fields.world);
      if (
        world === undefined ||
        (world.tenantId !== undefined &&
          world.tenantId !== options.scope.tenantId &&
          !ledger.homes().some((home) => home.tenantId === world.tenantId))
      )
        return json({ error: "invalid-body" }, 400);
      return json({ token: await mintGuest(subject, world) }, 201);
    }
    return json({
      issuer,
      subject,
      audience,
      issuedAt,
      expiresAt,
      scope: tokenScope(verified),
      town: guestScope(),
      narrator: narrator ?? null,
    });
  }

  /**
   * `/internal/program-guests`, for the MCP adapter alone: a token of the guest a trusted program
   * calls `name`. The guest is worked out from the program and the name, so it is the same one each
   * time, no other program reaches it, and nothing is kept.
   */
  async function programGuest(request: Request, verifier: TrustedIssuers): Promise<Response> {
    if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
    const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    const caller = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
    if (!caller || caller.callerKind === "service" || caller.issuer === guest.issuer)
      return json(
        { error: "untrusted-host", reason: "This world does not trust the caller." },
        401,
      );
    const fields = await fieldsOf(request);
    if (fields instanceof Response) return fields;
    const { name } = fields;
    if (!sharedGuests && !privateGuests) return notShared();
    if (name === undefined) return json({});
    if (typeof name !== "string" || name === "") return json({ error: "invalid-body" }, 400);
    const subject = `program:${fingerprint(JSON.stringify([await viewerId(caller), name]))}`;
    return json({ token: await mintGuest(subject) }, 201);
  }

  function bind(resolveIdentity: IdentityLinkResolver = async () => undefined) {
    const verifier = new TrustedIssuers(
      composeIssuerPorts(JSON.stringify(issuers), JSON.stringify(keys), options.environment).map(
        (port) =>
          port.issuer !== guest.issuer
            ? port
            : {
                ...port,
                // Every check of a guest token, the runtime's own included, comes through here.
                async verify(token: string) {
                  const verified = await port.verify(token);
                  if (await ledger.ended(await tokenDigest(token)))
                    throw new TokenRefusedError("token-expired");
                  return verified;
                },
              },
      ),
      resolveIdentity,
    );

    return {
      verifier,
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        if (path === "/internal/guest-scope")
          return json({ scope: guestScope(), homes: ledger.homes() });
        if (path === "/internal/guest-narrator") return json({ narrator: narrator ?? null });
        if (path === "/internal/program-guests") return programGuest(request, verifier);
        return sharedGuest(request, verifier);
      },
    };
  }
  return { bind, mintGuest, keys, issuers, guest, tokenScope, guestScope };
}
