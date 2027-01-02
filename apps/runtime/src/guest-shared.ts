// Guests in a world's shared space (issue 1761): a world whose pack sets `sharedGuests` lets a caller
// with no account play beside its signed-in visitors. The guest's identity is a token of the world's
// own living guest issuer. Joining admits that (issuer, subject) as a distinct visitor of the live
// timeline. The token is never logged.

import { TokenRefusedError, type VerifiedToken } from "@clockgrove/application";
import { sha256Hex } from "@clockgrove/kernel";
import { base64url } from "jose";
import {
  type GuestLedger,
  type openGuestPasses,
  secretDigest,
  type Town,
} from "./living-guests.js";
import { guestLookup } from "./play-caller.js";
import { worldIntroduction } from "./world-introduction.js";

export { type GuestActionStep, openGuestActions } from "./guest-actions.js";
export {
  DIGEST_HEADER,
  type GuestBucket,
  type GuestEnvironment,
  type GuestLedger,
  guestDefinitionKey,
  readGuestDefinition,
} from "./living-guests.js";

import {
  composeIssuerPorts,
  type IdentityLinkResolver,
  type IssuedToken,
  type TrustedIssuerPort,
  type TrustedIssuerSetting,
  TrustedIssuers,
} from "./trusted-issuers.js";

export const GUEST_JOIN_ROUTE = "/v1/runtime/guests/join";
export const GUEST_PATH = "/v1/guests/guest";
export const PERCEPTIONS = "perceptions";
export const GUEST_TALK_ROUTE = "/v1/runtime/guests/talk";

/** Only for the credential before world authorization. A player with this id can now be signed in. */
export function isGuestCredentialPrincipal(principalId: string) {
  return principalId.startsWith("guest:");
}

type GuestScope = Readonly<Town>;

/** The shared-space scope each token verified by a guest issuer was issued for. */
const guestScopes = new WeakMap<VerifiedToken, GuestScope>();

/**
 * Whether a guest issuer verified `token`. A guest identity is reserved for guest admission: it is
 * never linked to another principal.
 */
export function isGuestToken(token: object) {
  return guestScopes.has(token as VerifiedToken);
}

/** The private world each verified guest token names in full. */
const privateWorlds = new WeakMap<object, GuestScope>();

export const verifiedPrivateWorld = (token: object) => privateWorlds.get(token);

export function verifiedGuestScope(token: VerifiedToken) {
  return guestScopes.get(token);
}
export const SCOPE_KEYS = ["spaceId", "tenantId", "timelineId", "worldId"];

const text = (value: unknown) => typeof value === "string" && value !== "";

/**
 * The world's guest issuer as a trusted issuer: `GET /v1/guests/guest` on the world's own
 * issuer answers for a token only in a world that lets guests in.
 */
export function guestIssuerPort(
  issuer: string,
  games: (request: Request) => Promise<Response>,
  origin: string,
): TrustedIssuerPort {
  return {
    issuer,
    guestHandles: true,
    async verify(token: string): Promise<VerifiedToken> {
      let response: Response;
      let body: Record<string, unknown>;
      try {
        response = await guestLookup(token, () =>
          games(
            new Request(`${origin}${GUEST_PATH}`, {
              headers: { authorization: `Bearer ${token}` },
            }),
          ),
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
      if (body.privateWorld === true)
        privateWorlds.set(verified, { tenantId, worldId, timelineId, spaceId });
      return verified;
    },
  };
}

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });
// The longest request names only two objects. Leave room for long public handles.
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

export async function viewerId({ issuer, subject }: Pick<IssuedToken, "issuer" | "subject">) {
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

export const notShared = (): Response =>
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
const signedIn = () =>
  json({ error: "guest-signed-in", reason: "This person now plays signed in." }, 403);
const refusedPass = () => json({ error: "pass-refused", reason: "This pass can't be used." }, 403);

export interface GuestTransfers {
  registerPlay?: (worldId: string, tenant?: string) => Promise<void>;
  claimGuest?: (
    account: string,
    scope: Town,
    digest: string,
    guest?: { issuer: string; subject: string; stay: string },
  ) => Promise<string>;
  /** The living world alone knows whether the verified guest still belongs. */
  playerStay?: (
    guest: Pick<IssuedToken, "issuer" | "subject">,
    scope: { tenantId: string; worldId: string; timelineId: string; spaceId: string | undefined },
  ) => Promise<
    | { stay: string; markPlayed(): Promise<boolean>; record(): Promise<unknown> }
    | "signed-in"
    | undefined
  >;
}

export function openGuestIssuer(options: {
  media?: import("./world-media.js").WorldMediaSettings;
  guest: { issuer: string; audience: string };
  issuers: readonly TrustedIssuerSetting[];
  keys: Readonly<Record<string, string>>;
  environment: string;
  scope: Omit<Town, "spaceId">;
  spaces: readonly string[];
  ledger: GuestLedger;
  now: () => number;
  policy: import("./world-introduction.js").PublicPolicy & {
    sharedFeatures?: readonly string[];
    narrator?: unknown;
    sharedGuests?: boolean;
    privateGuests?: boolean;
  };
}) {
  const {
    ledger,
    policy: { narrator, sharedGuests, privateGuests = sharedGuests },
  } = options;
  const guestScope = () => ({
    tenantId: options.scope.tenantId,
    worldId: options.scope.worldId,
    timelineId: options.scope.timelineId,
    spaceId: options.spaces[0]!,
  });
  const tokenScope = ({ claims }: Pick<IssuedToken, "claims">) => ({
    ...guestScope(),
    ...guestWorld(claims.world),
  });
  const { guest } = options;
  // Reserve the installation's issuer name even when a configured issuer claims it.
  const issuers = options.issuers.filter(({ issuer }) => issuer !== guest.issuer);
  const privateWorld = (world?: GuestWorld) => world && world.worldId !== options.scope.worldId;
  // Shared guests follow the current town across pack versions. Only explicit destinations persist.
  const mintGuest = async (subject: string = crypto.randomUUID(), world?: GuestWorld) => {
    // 192 random bits fit in 32 base64url characters, independent of subject and world size.
    const token = `cgg_${base64url.encode(crypto.getRandomValues(new Uint8Array(24)))}`;
    const digest = await secretDigest(token);
    const issuedAt = options.now();
    ledger.issue(digest, {
      issuer: guest.issuer,
      audience: [guest.audience],
      subject,
      issuedAt,
      // Keep a campaign resumable for a year without a refresh service.
      expiresAt: issuedAt + 365 * 86_400_000,
      claims: {
        ...(world && { world }),
        ...(privateWorld(world) &&
          ledger.privateGeneration && { privateGeneration: ledger.privateGeneration }),
      },
    });
    return token;
  };

  /**
   * `/v1/guests/guest`: a guest identity for the world's shared space, when it lets guests in.
   * A `POST` with a guest's own token and a private `world` answers a token of theirs for that world.
   */
  async function sharedGuest(request: Request, verifier: TrustedIssuers): Promise<Response> {
    if (request.method !== "POST" && request.method !== "GET")
      return json({ error: "method-not-allowed" }, 405);
    if (!sharedGuests && !privateGuests) return notShared();
    const auth = request.headers.get("authorization");
    const minting = request.method === "POST";
    if (minting && auth === null) {
      const fields = await fieldsOf(request);
      if (fields instanceof Response) return fields;
      return json(
        { token: await mintGuest(), scope: guestScope(), narrator: narrator ?? null },
        201,
      );
    }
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
      return json(
        {
          token: await mintGuest(subject, {
            ...world,
            tenantId: world.tenantId ?? options.scope.tenantId,
          }),
        },
        201,
      );
    }
    const named = guestWorld(verified.claims.world);
    return json({
      issuer,
      subject,
      audience,
      issuedAt,
      expiresAt,
      // A token that omits its tenant is read in the current pack's, which may not be its world's.
      ...(named?.tenantId !== undefined &&
        privateWorld(named) &&
        !ledger.homes().some(({ worldId }) => worldId === named.worldId) && { privateWorld: true }),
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
      [
        ...composeIssuerPorts(
          JSON.stringify(issuers),
          JSON.stringify(options.keys),
          options.environment,
        ),
        {
          issuer: guest.issuer,
          guestHandles: true,
          async verify(token: string) {
            const verified = ledger.lookup(await secretDigest(token));
            if (
              !verified ||
              verified.issuer !== guest.issuer ||
              verified.audience[0] !== guest.audience
            )
              throw new TokenRefusedError("invalid-signature");
            if (
              verified.expiresAt <= options.now() ||
              (ledger.privateGeneration &&
                privateWorld(guestWorld(verified.claims.world)) &&
                verified.claims.privateGeneration !== ledger.privateGeneration)
            )
              throw new TokenRefusedError("token-expired");
            return verified;
          },
        },
      ],
      resolveIdentity,
    );

    return {
      verifier,
      async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        if (path === "/internal/guest-scope")
          return json({ scope: guestScope(), homes: ledger.homes() });
        if (path === "/internal/guest-narrator")
          return json({
            narrator: narrator ?? null,
            ...worldIntroduction(options.policy),
            sharedGuests: !!sharedGuests,
            privateGuests: !!privateGuests,
            sharedFeatures: [
              ...(options.policy.sharedFeatures ?? []),
              ...(options.media?.paid && "painter" in options.media.paid.making
                ? ["painting", "strip"]
                : options.media?.shipped
                  ? ["painting"]
                  : []),
            ],
          });
        if (path === "/internal/program-guests") return programGuest(request, verifier);
        return sharedGuest(request, verifier);
      },
    };
  }
  function transfers(store: ReturnType<typeof openGuestPasses>, transfer: GuestTransfers) {
    const currentStay = (token: IssuedToken) => transfer.playerStay?.(token, tokenScope(token));
    function passGuest(holder: { subject: string }) {
      try {
        const scoped = JSON.parse(holder.subject) as {
          subject: unknown;
          world: unknown;
          stay: unknown;
        };
        const world = guestWorld(scoped.world);
        if (
          typeof scoped.subject === "string" &&
          typeof scoped.stay === "string" &&
          (scoped.world === undefined || world)
        )
          return { subject: scoped.subject, world, stay: scoped.stay };
      } catch {
        return undefined;
      }
      return undefined;
    }

    const admits = (world?: GuestWorld) =>
      world && world.worldId !== options.scope.worldId ? privateGuests : sharedGuests;
    /**
     * `POST /v1/guests/passes`: a few words that carry the guest who asks into another app as
     * the same visitor, in the world their token names. Only this answer holds
     * them.
     */
    async function issuePass(request: Request, verifier: TrustedIssuers): Promise<Response> {
      if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
      const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
      const verified =
        credential && (await verifier.verifyToken(credential).catch(() => undefined));
      if (!verified || verified.callerKind === "service")
        return json({ error: "invalid-token" }, 401);
      if (verified.issuer !== guest.issuer)
        return json(
          { error: "not-a-guest", reason: "Only a guest needs a pass. Sign in to the other app." },
          403,
        );
      const fields = await fieldsOf(request);
      if (fields instanceof Response) return fields;
      if (Object.keys(fields).length) return json({ error: "invalid-body" }, 400);
      const world = guestWorld(verified.claims.world);
      if (!admits(world)) return notShared();
      const { subject } = verified;
      // For living play the pass subject is the guest in the world of the verified
      // token. Keep that identity together for the lifetime of the one-use pass.
      const member = await currentStay(verified);
      if (member === "signed-in") return signedIn();
      if (!member) return refusedPass();
      const passSubject = JSON.stringify({ subject, world, stay: member.stay });
      if (world && world.worldId !== options.scope.worldId && !(await member.markPlayed()))
        return refusedPass();
      if (world)
        await transfer.registerPlay?.(world.worldId, world.tenantId ?? guestScope().tenantId);
      const issued = await store.issuePass(
        {
          viewer: await viewerId(verified),
          subject: passSubject,
        },
        credential,
      );
      if (!issued) return json({ error: "invalid-token" }, 401);
      return json({ ...issued, expiresAt: new Date(issued.expiresAt).toISOString() });
    }

    /**
     * `POST /v1/guests/carry-on`: a pass's words, in place of a credential, answer what joining
     * answers there, for the visitor who asked for the pass, with a new token. `endOld` ends the
     * token they asked with.
     */
    async function carryOn(request: Request, verifier: TrustedIssuers): Promise<Response> {
      const fields = await fieldsOf(request);
      if (fields instanceof Response) return fields;
      const { pass, endOld = false, ...rest } = fields;
      if (Object.keys(rest).length || typeof pass !== "string" || typeof endOld !== "boolean")
        return json({ error: "invalid-body" }, 400);
      const { holder } = await store.lookupPass(pass);
      if (!holder) return refusedPass();
      const visitor = passGuest(holder);
      if (!visitor) return refusedPass();
      const { world } = visitor;
      if (!admits(world)) return notShared();
      const token = await mintGuest(visitor.subject, world);
      const carried = await verifier.verifyToken(token);
      if ((await viewerId(carried)) !== holder.viewer) return refusedPass();

      const member = await currentStay(carried);
      if (member === "signed-in") return signedIn();
      if (!member || member.stay !== visitor.stay) return refusedPass();
      const answered = await store.usePass(pass, endOld, () =>
        json({ token, scope: tokenScope(carried), narrator: narrator ?? null }),
      );
      if (!answered) return refusedPass();
      if (world && world.worldId !== options.scope.worldId && !(await member.markPlayed()))
        return refusedPass();
      await member.record();
      answered.endAfterReceipt?.();
      return answered.response;
    }

    // Only the internal member binding supplies the authenticated account. A missing
    // Worker entry can still be a retry of a transaction that already committed.
    async function claimPass(request: Request, verifier: TrustedIssuers): Promise<Response> {
      const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
      const verified = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
      if (!verified || verified.callerKind === "service" || verified.issuer === guest.issuer)
        return refusedPass();
      const fields = await fieldsOf(request);
      if (fields instanceof Response) return fields;
      const { account, pass } = fields;
      if (typeof account !== "string" || typeof pass !== "string")
        return json({ error: "invalid-body" }, 400);
      const { holder, digest } = await store.lookupPass(pass);
      const visitor = holder && passGuest(holder);
      const claimant = visitor && {
        issuer: guest.issuer,
        subject: visitor.subject,
        stay: visitor.stay,
      };
      if (holder && (!claimant || (await viewerId(claimant)) !== holder.viewer))
        return refusedPass();
      const scope = { ...guestScope(), ...visitor?.world };
      if (!scope.spaceId || !transfer.claimGuest) return refusedPass();
      const result = await transfer.claimGuest(
        account,
        { ...scope, spaceId: scope.spaceId },
        digest,
        claimant,
      );
      if (result === "private")
        return json(
          {
            error: "private-pass",
            reason: "A pass from a private world cannot be used to sign in.",
          },
          403,
        );
      if (result === "claimed") return json({ scope });
      if (result === "already-joined")
        return json(
          { error: result, reason: "This account has already joined this world as a player." },
          403,
        );
      if (result === "signed-in") return signedIn();
      return refusedPass();
    }

    function retirePasses(retired: (world: GuestWorld) => boolean) {
      store.retirePasses((subject) => {
        const world = passGuest({ subject })?.world;
        return world !== undefined && retired(world);
      });
    }
    return { issuePass, carryOn, claimPass, retirePasses };
  }
  return { transfers, bind, guest, tokenScope, guestScope };
}
