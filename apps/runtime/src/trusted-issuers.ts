// The engine's edge for identity (issue 669): it signs no one in. A world's deployment settings name
// the token issuers it trusts; every request and scene connection carries a token from one of them,
// checked here with jose (signature, issuer, audience, expiry) and mapped from (issuer, subject) to
// the Management identity link. Nothing past this file sees the token.
import {
  AuthenticationRefusedError,
  type AuthProviderPort,
  type IssuerPort,
  type TokenRefusalReason,
  TokenRefusedError,
  type VerifiedExternalIdentity,
  type VerifiedToken,
} from "@clockgrove/application";
import {
  ENGINE_FACT_NAMES,
  type EngineFacts,
  type ExternalIdentityId,
  MEDIA_KINDS,
  type MediaKind,
} from "@clockgrove/contracts";
import {
  type CallerTarget,
  type CheckedCaller,
  databaseFailureClass,
} from "@clockgrove/persistence";
import {
  base64url,
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import { now as runtimeNow } from "./clock.js";
import { admissionChecks } from "./play-caller.js";

/** Engine fact → the claim's name in one issuer's tokens. */
export type ClaimMapping = { readonly [F in keyof EngineFacts]?: string };

/** One trusted issuer as a deployment names it in `TRUSTED_ISSUERS`. */
export type TrustedIssuerSetting = (
  | {
      /** An OpenID Connect issuer, checked through the keys its discovery document publishes. */
      readonly kind: "oidc";
      readonly issuer: string;
      readonly audience: string;
    }
  | {
      /** A game's own backend minting short-lived world tokens with a key in `TRUSTED_ISSUER_KEYS`. */
      readonly kind: "shared-key";
      readonly issuer: string;
      readonly audience: string;
    }
  | {
      /** The built-in test issuer: its public keys inline. Honoured only in `local` and `ci`. */
      readonly kind: "test";
      readonly issuer: string;
      readonly audience: string;
      readonly jwks: JSONWebKeySet;
    }
) & {
  readonly claims?: ClaimMapping;
  /** Whose tokens the issuer mints: people's (the default) or a game backend's own credential. */
  readonly callerKind?: "person" | "service";
};

/** An issuer's check with the claim mapping that turns its verified claims into engine facts. */
export type TrustedIssuerPort = IssuerPort & {
  readonly guestHandles?: true;
  readonly claims?: ClaimMapping;
  readonly callerKind?: "service";
};

interface IssuerIdentity {
  readonly issuer: string;
  readonly audience: string;
  readonly claims?: ClaimMapping | undefined;
  readonly callerKind?: "person" | "service" | undefined;
}

/** A verified token, marked when it came from a service issuer. */
export type IssuedToken = VerifiedToken & { readonly callerKind?: "service" };

/** Engineering bound: far above any real JWT, refused unread above it. */
export const MAX_TOKEN_BYTES = 8 * 1024;
/** RFC 7518 §3.2: an HS256 key is at least as long as the hash output. */
const MIN_SHARED_KEY_BYTES = 32;
const ASYMMETRIC_ALGORITHMS = ["RS256", "PS256", "ES256", "EdDSA"];
const SHARED_KEY_ALGORITHMS = ["HS256"];
const TEST_ENVIRONMENTS = new Set(["local", "ci"]);

export interface IssuerOptions {
  /** The runtime's clock by default; tests pin it. */
  readonly now?: () => number;
  /** Discovery and key fetches; the platform's fetch by default. */
  readonly fetch?: typeof fetch;
}

export const isGuestHandle = (token: string) => /^cgg_[\w-]{32}$/u.test(token);

/** The token's claimed issuer, read before verification only to choose who verifies it. */
function claimedIssuer(token: string): string {
  if (
    new TextEncoder().encode(token).byteLength > MAX_TOKEN_BYTES ||
    !/^[\w-]+(\.[\w-]*){2}$/u.test(token)
  )
    throw new TokenRefusedError("malformed-token");
  let header: ReturnType<typeof decodeProtectedHeader>;
  let payload: JWTPayload;
  try {
    header = decodeProtectedHeader(token);
    payload = decodeJwt(token);
  } catch {
    throw new TokenRefusedError("malformed-token");
  }
  if (typeof header.alg !== "string" || header.alg.toLowerCase() === "none")
    throw new TokenRefusedError("unsigned-token");
  if (typeof payload.iss !== "string" || payload.iss === "")
    throw new TokenRefusedError("unknown-issuer");
  return payload.iss;
}

function refusal(error: unknown): TokenRefusalReason {
  if (error instanceof TokenRefusedError) return error.reason;
  if (error instanceof errors.JWTExpired) return "token-expired";
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === "aud") return "wrong-audience";
    if (error.claim === "iss") return "unknown-issuer";
    if (error.claim === "nbf" || error.claim === "iat") return "token-not-yet-valid";
    return "malformed-token";
  }
  if (
    error instanceof errors.JWSSignatureVerificationFailed ||
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JOSEAlgNotAllowed
  )
    return "invalid-signature";
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid)
    return "issuer-unavailable";
  if (error instanceof errors.JOSEError) return "malformed-token";
  return "issuer-unavailable";
}

/** One issuer's check: jose verifies; the result keeps only what the engine reads. */
function issuerPort(
  setting: IssuerIdentity,
  key: () => Promise<JWTVerifyGetKey | Uint8Array>,
  algorithms: readonly string[],
  now: () => number,
): TrustedIssuerPort {
  return {
    issuer: setting.issuer,
    ...(setting.claims === undefined ? {} : { claims: setting.claims }),
    ...(setting.callerKind === "service" ? { callerKind: "service" as const } : {}),
    async verify(token: string): Promise<VerifiedToken> {
      try {
        if (claimedIssuer(token) !== setting.issuer) throw new TokenRefusedError("unknown-issuer");
        const verifier = await key();
        const options = {
          issuer: setting.issuer,
          audience: setting.audience,
          algorithms: [...algorithms],
          requiredClaims: ["exp", "sub"],
          clockTolerance: 0,
          currentDate: new Date(now()),
        };
        const { payload } =
          verifier instanceof Uint8Array
            ? await jwtVerify(token, verifier, options)
            : await jwtVerify(token, verifier, options);
        if (typeof payload.sub !== "string" || payload.sub === "" || payload.exp === undefined)
          throw new TokenRefusedError("malformed-token");
        const { iss: _iss, sub, aud, exp, iat, nbf: _nbf, jti: _jti, ...claims } = payload;
        return Object.freeze({
          issuer: setting.issuer,
          subject: sub,
          audience: Object.freeze(typeof aud === "string" ? [aud] : [...(aud ?? [])]),
          issuedAt: (iat ?? Math.floor(now() / 1000)) * 1000,
          expiresAt: exp * 1000,
          claims: Object.freeze(claims),
        });
      } catch (error) {
        // jose's messages may quote claims; only the closed reason leaves.
        throw new TokenRefusedError(refusal(error));
      }
    },
  };
}

/**
 * jose's own bounds for a remote key set (`createRemoteJWKSet` defaults): a fetch is aborted after
 * 5 s and a key set is refetched for an unseen key at most once per 30 s. Discovery, our own fetch,
 * keeps the same two: a slow issuer cannot hold a request longer, and a failed discovery is retried
 * at most once per cooldown however many tokens name the issuer.
 */
const DISCOVERY_TIMEOUT_MS = 5_000;
const DISCOVERY_COOLDOWN_MS = 30_000;
/** Engineering bound: published discovery documents are a few KiB; refused unread above it. */
const MAX_DISCOVERY_BYTES = 64 * 1024;

/** The response body as text, refused once it passes `limit` bytes. */
async function boundedText(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > limit) throw new TokenRefusedError("issuer-unavailable");
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new TokenRefusedError("issuer-unavailable");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Errors about the token's own key choice; anything else from the key set is the issuer failing. */
function isKeySelectionError(error: unknown): boolean {
  return (
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWKSMultipleMatchingKeys ||
    error instanceof errors.JOSEAlgNotAllowed ||
    error instanceof errors.JOSENotSupported
  );
}

/** An OpenID Connect issuer: keys from its discovery document's `jwks_uri`; rotation is refetched. */
export function oidcIssuer(
  setting: IssuerIdentity,
  options: IssuerOptions = {},
): TrustedIssuerPort {
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? runtimeNow;
  let keys: Promise<JWTVerifyGetKey> | undefined;
  let failedAt: number | undefined;
  const discover = async (): Promise<JWTVerifyGetKey> => {
    const discovery = new URL(
      `${setting.issuer.replace(/\/$/u, "")}/.well-known/openid-configuration`,
    );
    let document: { issuer?: unknown; jwks_uri?: unknown };
    try {
      const response = await fetcher(discovery, {
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (response.status !== 200) throw new TokenRefusedError("issuer-unavailable");
      document = JSON.parse(await boundedText(response, MAX_DISCOVERY_BYTES)) as typeof document;
    } catch {
      throw new TokenRefusedError("issuer-unavailable");
    }
    if (
      document === null ||
      typeof document !== "object" ||
      document.issuer !== setting.issuer ||
      typeof document.jwks_uri !== "string" ||
      !URL.canParse(document.jwks_uri)
    )
      throw new TokenRefusedError("issuer-unavailable");
    const jwksUri = new URL(document.jwks_uri);
    if (jwksUri.protocol !== "https:") throw new TokenRefusedError("issuer-unavailable");
    // jose refetches the key set when a token names a key it has not seen (rotation), at most once
    // per 30 s cooldown, and treats a cached set as stale after 10 min (its defaults).
    const remote = createRemoteJWKSet(jwksUri, {
      ...(options.fetch === undefined
        ? {}
        : {
            [customFetch]: (url: string, init: RequestInit) =>
              (options.fetch as typeof fetch)(url, init),
          }),
    });
    // jose reports a key-set endpoint that is down (non-200, not JSON, timeout, network) as a plain
    // JOSEError; the client must read that as "retry later", not "mint a new token".
    return async (header, token) => {
      try {
        return await remote(header, token);
      } catch (error) {
        if (isKeySelectionError(error)) throw error;
        throw new TokenRefusedError("issuer-unavailable");
      }
    };
  };
  return issuerPort(
    setting,
    () => {
      if (keys === undefined && failedAt !== undefined && now() - failedAt < DISCOVERY_COOLDOWN_MS)
        return Promise.reject(new TokenRefusedError("issuer-unavailable"));
      keys ??= discover().then(
        (verifier) => {
          failedAt = undefined;
          return verifier;
        },
        (error: unknown) => {
          keys = undefined;
          failedAt = now();
          throw error;
        },
      );
      return keys;
    },
    ASYMMETRIC_ALGORITHMS,
    now,
  );
}

/** A game backend's shared key: it mints short-lived HS256 world tokens for its players. */
export function sharedKeyIssuer(
  setting: IssuerIdentity,
  key: Uint8Array,
  options: IssuerOptions = {},
): TrustedIssuerPort {
  if (key.byteLength < MIN_SHARED_KEY_BYTES) throw new TypeError("shared issuer key too short");
  return issuerPort(setting, async () => key, SHARED_KEY_ALGORITHMS, options.now ?? runtimeNow);
}

/** The built-in test issuer's verifying half: its public key set, inline, with no network. */
export function testIssuer(
  setting: IssuerIdentity & { readonly jwks: JSONWebKeySet },
  options: IssuerOptions = {},
): TrustedIssuerPort {
  const keys = createLocalJWKSet(setting.jwks);
  return issuerPort(setting, async () => keys, ASYMMETRIC_ALGORITHMS, options.now ?? runtimeNow);
}

/**
 * The trusted issuers a deployment names: `TRUSTED_ISSUERS` (a JSON list of settings) and
 * `TRUSTED_ISSUER_KEYS` (a secret JSON object, issuer → base64url shared key). Throws on any invalid
 * entry: a deployment that names an issuer it cannot check trusts none.
 */
export function trustedIssuersFromSettings(
  settings: string | undefined,
  keys: string | undefined,
  environment: string | undefined,
  options: IssuerOptions = {},
): readonly TrustedIssuerPort[] {
  const cached = composedIssuers;
  if (
    cached !== undefined &&
    cached.settings === settings &&
    cached.keys === keys &&
    cached.environment === environment &&
    cached.fetch === options.fetch &&
    cached.now === options.now
  )
    return cached.issuers;
  const issuers = composeIssuerPorts(settings, keys, environment, options);
  composedIssuers = { settings, keys, environment, ...options, issuers };
  return issuers;
}

/** `trustedIssuersFromSettings` without the isolate's one-slot cache, for a second issuer set. */
export function composeIssuerPorts(
  settings: string | undefined,
  keys: string | undefined,
  environment: string | undefined,
  options: IssuerOptions = {},
): readonly TrustedIssuerPort[] {
  return Object.freeze(buildTrustedIssuers(settings, keys, environment, options));
}

/**
 * The isolate's composed issuers. The runtime composes on every request, but the issuer ports hold
 * the discovery result and jose's key-set cache and cooldown: rebuilt per request, every request
 * would refetch discovery and keys. One slot: an isolate serves one deployment's settings.
 */
let composedIssuers:
  | {
      readonly settings: string | undefined;
      readonly keys: string | undefined;
      readonly environment: string | undefined;
      readonly fetch?: typeof fetch | undefined;
      readonly now?: (() => number) | undefined;
      readonly issuers: readonly TrustedIssuerPort[];
    }
  | undefined;

function buildTrustedIssuers(
  settings: string | undefined,
  keys: string | undefined,
  environment: string | undefined,
  options: IssuerOptions,
): TrustedIssuerPort[] {
  if (settings === undefined || settings.trim() === "") return [];
  const list: unknown = JSON.parse(settings);
  const secrets: unknown = keys === undefined || keys.trim() === "" ? {} : JSON.parse(keys);
  if (
    !Array.isArray(list) ||
    secrets === null ||
    typeof secrets !== "object" ||
    Array.isArray(secrets)
  )
    throw new TypeError("invalid trusted issuer settings");
  const seen = new Set<string>();
  return list.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry))
      throw new TypeError("invalid trusted issuer");
    const {
      kind,
      issuer,
      audience,
      jwks,
      claims: mapping,
      callerKind,
    } = entry as Record<string, unknown>;
    if (
      typeof issuer !== "string" ||
      issuer.trim() !== issuer ||
      issuer === "" ||
      typeof audience !== "string" ||
      audience.trim() !== audience ||
      audience === "" ||
      seen.has(issuer)
    )
      throw new TypeError("invalid trusted issuer");
    seen.add(issuer);
    const claims = claimMapping(mapping);
    if (callerKind !== undefined && callerKind !== "person" && callerKind !== "service")
      throw new TypeError("invalid caller kind");
    if (kind === "oidc") {
      if (new URL(issuer).protocol !== "https:") throw new TypeError("OIDC issuer must be https");
      return oidcIssuer({ issuer, audience, claims, callerKind }, options);
    }
    if (kind === "shared-key") {
      const key = (secrets as Record<string, unknown>)[issuer];
      if (typeof key !== "string") throw new TypeError("shared issuer key missing");
      return sharedKeyIssuer({ issuer, audience, claims, callerKind }, sharedKey(key), options);
    }
    if (kind === "test") {
      if (!TEST_ENVIRONMENTS.has(environment ?? ""))
        throw new TypeError("the test issuer is trusted only in local and ci");
      if (jwks === null || typeof jwks !== "object" || !Array.isArray((jwks as JSONWebKeySet).keys))
        throw new TypeError("invalid test issuer keys");
      return testIssuer(
        { issuer, audience, claims, callerKind, jwks: jwks as JSONWebKeySet },
        options,
      );
    }
    throw new TypeError("unknown trusted issuer kind");
  });
}

/** An entry's `claims`: engine fact names only, each naming a claim. */
function claimMapping(value: unknown): ClaimMapping | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("invalid claim mapping");
  for (const [fact, claim] of Object.entries(value))
    if (
      !(ENGINE_FACT_NAMES as readonly string[]).includes(fact) ||
      typeof claim !== "string" ||
      claim === ""
    )
      throw new TypeError("invalid claim mapping");
  return Object.freeze({ ...value }) as ClaimMapping;
}

/** The engine facts a verified token's mapped claims carry; a missing or mistyped claim is no fact. */
function engineFacts(
  claims: VerifiedToken["claims"],
  mapping: ClaimMapping | undefined,
): EngineFacts {
  if (mapping === undefined) return Object.freeze({});
  const read = (fact: keyof EngineFacts) => {
    const name = mapping[fact];
    return name === undefined || !Object.hasOwn(claims, name) ? undefined : claims[name];
  };
  const ageVerified = read("ageVerified");
  const role = read("role");
  const region = read("region");
  const media = read("media");
  return Object.freeze({
    ...(typeof role === "string" && role !== "" ? { role } : {}),
    ...(typeof ageVerified === "boolean" ? { ageVerified } : {}),
    ...(typeof region === "string" && region !== "" ? { region } : {}),
    ...(isMediaKinds(media) ? { media: Object.freeze([...media]) } : {}),
  });
}

/** A media claim is distinct media kinds; anything else grants nothing. */
function isMediaKinds(value: unknown): value is readonly MediaKind[] {
  return (
    Array.isArray(value) &&
    new Set(value).size === value.length &&
    value.every((kind) => (MEDIA_KINDS as readonly unknown[]).includes(kind))
  );
}

/**
 * The OpenID Connect issuers the world trusts, from the same validated settings as the runtime's
 * provider: none when any entry is invalid, since the world then trusts no issuer at all.
 */
export function oidcIssuers(env: {
  readonly TRUSTED_ISSUERS?: string | undefined;
  readonly TRUSTED_ISSUER_KEYS?: string | undefined;
  readonly PROVIDER_ENVIRONMENT?: string | undefined;
}): readonly string[] {
  try {
    trustedIssuersFromSettings(
      env.TRUSTED_ISSUERS,
      env.TRUSTED_ISSUER_KEYS,
      env.PROVIDER_ENVIRONMENT,
    );
    const list = JSON.parse(env.TRUSTED_ISSUERS ?? "[]") as readonly TrustedIssuerSetting[];
    return list.flatMap((entry) => (entry.kind === "oidc" ? [entry.issuer] : []));
  } catch {
    return [];
  }
}

/** A shared key's secret value: unpadded base64url only, decoded by jose. */
function sharedKey(value: string): Uint8Array {
  if (!/^[\w-]+$/u.test(value)) throw new TypeError("shared issuer key must be base64url");
  return base64url.decode(value);
}

// Bound to the verified object for this request only. Tickets must resolve their pair again.
const callers = new WeakMap<VerifiedExternalIdentity, CheckedCaller>();
export const checkedCaller = (identity: VerifiedExternalIdentity) => callers.get(identity);
const goneChecks = new WeakMap<VerifiedExternalIdentity, () => Promise<boolean>>();

/** Whether the private world of the guest token behind `identity` no longer exists. */
export const identityWorldGone = async (identity: VerifiedExternalIdentity): Promise<boolean> =>
  (await goneChecks.get(identity)?.()) ?? false;

/**
 * The runtime's authentication provider: the token's issuer must be one the world trusts, and the
 * verified (issuer, subject) must be linked to a Management identity. Refusals name their reason.
 */
export class TrustedIssuers implements AuthProviderPort, TokenVerifierPort {
  private readonly guest: TrustedIssuerPort | undefined;
  private readonly byIssuer: ReadonlyMap<string, TrustedIssuerPort>;

  constructor(
    issuers: readonly TrustedIssuerPort[],
    private readonly resolveIdentity: IdentityLinkResolver,
    private readonly gone?: TokenVerifierPort["worldGone"],
  ) {
    this.guest = issuers.find((issuer) => issuer.guestHandles);
    this.byIssuer = new Map(
      issuers.filter((issuer) => !issuer.guestHandles).map((issuer) => [issuer.issuer, issuer]),
    );
  }

  async verifyToken(credential: string): Promise<IssuedToken> {
    const { issuer, token } = await this.verified(credential);
    return issuer.callerKind === "service"
      ? Object.freeze({ ...token, callerKind: "service" })
      : token;
  }

  async worldGone(token: IssuedToken): Promise<boolean> {
    return (await this.gone?.(token)) ?? false;
  }

  /** What the world reads of a token's mapped claims, its role say; no identity link required. */
  async facts(credential: string): Promise<EngineFacts> {
    const { issuer, token } = await this.verified(credential);
    return issuer.callerKind === "service" ? {} : engineFacts(token.claims, issuer.claims);
  }

  private async verified(credential: string) {
    const issuer = isGuestHandle(credential)
      ? this.guest
      : this.byIssuer.get(claimedIssuer(credential));
    if (issuer === undefined) throw new TokenRefusedError("unknown-issuer");
    return { issuer, token: await issuer.verify(credential) };
  }

  async authenticate(
    credential: string,
    target?: () => Promise<CallerTarget>,
  ): Promise<VerifiedExternalIdentity> {
    const { issuer, token } = await this.verified(credential);
    const scope = await target?.();
    let result: ExternalIdentityId | CheckedCaller | undefined;
    try {
      result = await this.resolveIdentity(token.issuer, token.subject, scope, token);
    } catch (error) {
      // A database that is away refuses nobody: the caller is told to try again.
      if (scope && databaseFailureClass(error) === "database_unavailable") throw error;
      if (scope) throw new AuthenticationRefusedError("authentication refused");
      throw new TokenRefusedError("issuer-unavailable");
    }
    const externalIdentityId = typeof result === "object" ? result.externalIdentityId : result;
    const gone = () => this.worldGone(token);
    if (externalIdentityId === undefined)
      throw new TokenRefusedError((await gone()) ? "world-gone" : "unmapped-identity");
    const identity: VerifiedExternalIdentity = Object.freeze({
      externalIdentityId,
      authentication: Object.freeze({
        issuer: token.issuer,
        authenticatedAt: token.issuedAt,
        expiresAt: token.expiresAt,
      }),
      facts: engineFacts(token.claims, issuer.claims),
      ...(issuer.callerKind === "service" ? { callerKind: "service" as const } : {}),
      tokenSubject: token.subject,
    });
    if (typeof result === "object") callers.set(identity, result);
    goneChecks.set(identity, gone);
    return identity;
  }
}

/** Maps a verified (issuer, subject) to its Management identity link, or to none. */
export type IdentityLinkResolver = (
  issuer: string,
  subject: string,
  target?: CallerTarget,
  token?: VerifiedToken,
) => Promise<ExternalIdentityId | CheckedCaller | undefined>;

/**
 * A token's signature, issuer, audience and expiry checked by the world's trusted issuers, with no
 * identity link required: the second token of an identity link names an identity not yet linked.
 */
export interface TokenVerifierPort {
  verifyToken(credential: string): Promise<IssuedToken>;
  /** Whether a verified guest token plays in a private world that no longer exists. */
  worldGone?(token: IssuedToken): Promise<boolean>;
}

export const refusingAuthenticationProvider: AuthProviderPort & TokenVerifierPort = {
  async authenticate() {
    throw new TokenRefusedError("unknown-issuer");
  },
  async verifyToken() {
    throw new TokenRefusedError("unknown-issuer");
  },
};

/**
 * The runtime's provider from its deployment settings. No trusted issuer, an invalid setting or no
 * identity links selects the refusing provider: a world trusts nobody by default.
 */
export function composeTrustedIssuers(
  env: {
    readonly TRUSTED_ISSUERS?: string | undefined;
    readonly TRUSTED_ISSUER_KEYS?: string | undefined;
    readonly PROVIDER_ENVIRONMENT?: string | undefined;
  },
  identityLinks: IdentityLinkResolver | undefined,
  options: IssuerOptions & {
    /** The world's own guest issuer, when it lets guests into its shared space. */
    readonly guest?: TrustedIssuerPort | undefined;
    readonly worldGone?: TokenVerifierPort["worldGone"];
  } = {},
): AuthProviderPort & TokenVerifierPort {
  try {
    const { guest } = options;
    const issuers = [
      // The guest issuer's name is reserved: a configured issuer of that
      // name is not trusted.
      ...trustedIssuersFromSettings(
        env.TRUSTED_ISSUERS,
        env.TRUSTED_ISSUER_KEYS,
        env.PROVIDER_ENVIRONMENT,
        options,
      ).filter(({ issuer }) => issuer !== guest?.issuer),
      ...(guest ? [guest] : []),
    ];
    if (issuers.length === 0 || typeof identityLinks !== "function")
      return refusingAuthenticationProvider;
    return new TrustedIssuers(
      admissionChecks()
        ? issuers.map((port) => ({
            ...port,
            verify: (credential: string) => {
              const verify = () => port.verify(credential);
              return (
                admissionChecks()?.token([port.issuer, port === guest, credential], verify) ??
                verify()
              );
            },
          }))
        : issuers,
      identityLinks,
      options.worldGone,
    );
  } catch {
    return refusingAuthenticationProvider;
  }
}
