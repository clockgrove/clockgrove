import type {
  AuthorityDecisionInputs,
  Caller,
  CallerAuthentication,
  CorrelationId,
  EngineFacts,
  ExternalIdentityId,
  GrantRef,
  PrincipalId,
  PrivacyCeiling,
  RoleId,
  SpaceId,
  TenantId,
  TimelineId,
  WorkspaceMembershipId,
  WorldId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";

import { decodeOpaqueId } from "@clockgrove/contracts";

import { NO_PRIVACY_CEILING } from "./authority-decision.js";

/**
 * An identity the edge verified, translated to its opaque Management link: which issuer vouched
 * for it and for how long, and the engine facts its token verified. The token itself never travels
 * past the edge.
 */
export interface VerifiedExternalIdentity {
  readonly externalIdentityId: ExternalIdentityId;
  readonly authentication: TokenAuthentication;
  readonly facts: EngineFacts;
  /**
   * `service` for a game backend calling with its own credential; absent means a person. Set only
   * when the deployment marks the issuer a service issuer, never by a token's claim.
   */
  readonly callerKind?: "service";
  /**
   * The subject the verified token named, under `authentication.issuer`: the caller a request
   * budget counts, which `externalIdentityId` (the Management link) is not.
   */
  readonly tokenSubject?: string;
}

/** How and when an identity was authenticated: the issuer, the token's issue and expiry times. */
export interface TokenAuthentication {
  readonly issuer: string;
  readonly authenticatedAt: number;
  readonly expiresAt: number;
}

export interface AuthProviderPort {
  authenticate(credential: string): Promise<VerifiedExternalIdentity>;
}

/** Why a token was refused. Stable codes: clients and tests read them, never a provider's text. */
export type TokenRefusalReason =
  | "malformed-token"
  | "unsigned-token"
  | "unknown-issuer"
  | "invalid-signature"
  | "wrong-audience"
  | "token-expired"
  | "token-not-yet-valid"
  | "unmapped-identity"
  | "issuer-unavailable"
  /** The principal's membership of the requested world is banned: world state, whatever the token. */
  | "membership-banned"
  | "guest-signed-in"
  /** The private world this guest token plays in no longer exists: expired, or its database recreated. */
  | "world-gone"
  /** A scene stream join without a valid connection ticket for its scope. */
  | "invalid-ticket"
  | "ticket-expired";

/** What an issuer vouches for once it has checked the token's signature, issuer, audience and expiry. */
export interface VerifiedToken {
  readonly issuer: string;
  readonly subject: string;
  readonly audience: readonly string[];
  /** Milliseconds since the epoch. */
  readonly issuedAt: number;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
  /** The token's remaining claims, as the issuer wrote them; read only through a claim mapping. */
  readonly claims: Readonly<Record<string, unknown>>;
}

/**
 * The issuer port at the engine's edge: one trusted issuer verifies one token, or refuses with
 * `TokenRefusedError`. Adapters (OIDC, a game backend's shared key, the test issuer) sit behind it.
 */
export interface IssuerPort {
  readonly issuer: string;
  verify(token: string): Promise<VerifiedToken>;
}

export class AuthenticationRefusedError extends Error {
  override readonly name: string = "AuthenticationRefusedError";
}

/** A refused token, naming the reason. Never carries the token or a provider's message. */
export class TokenRefusedError extends AuthenticationRefusedError {
  override readonly name = "TokenRefusedError";
  constructor(readonly reason: TokenRefusalReason) {
    super(`token refused: ${reason}`);
  }
}

/** Management authority. Resolving or linking identity never provisions a world. */
export interface PrincipalMappingPort {
  resolvePrincipal(identity: VerifiedExternalIdentity): Promise<PrincipalId | undefined>;
}

/**
 * Management authority to link a further (issuer, subject) to a principal that already exists, so a
 * game changing provider keeps its people. `taken` when the pair is already linked, revoked or not.
 */
export interface IdentityLinkPort {
  /** `linkedBy` is the (issuer, subject) of the identity that proved the principal, recorded with the time. */
  linkIdentity(
    issuer: string,
    subject: string,
    principalId: PrincipalId,
    linkedBy: { readonly issuer: string; readonly subject: string },
  ): Promise<"linked" | "taken">;
  /**
   * Admits a guest (no account) of an opted-in world as a distinct visitor of every space of the
   * live timeline; the same (issuer, subject) is always the same principal and persona.
   */
  admitGuest?(
    issuer: string,
    subject: string,
    scope: {
      readonly tenantId: string;
      readonly worldId: string;
      readonly timelineId: string;
      readonly activityOnly?: boolean;
      readonly privateEntry?: boolean;
    },
  ): Promise<
    | { readonly principalId: PrincipalId; readonly personaId: string }
    | "world-full"
    | "not-shared"
    | "guest-signed-in"
  >;
}

/**
 * The world grant that lets a membership link a further identity to its own principal. No role holds
 * it by default: a game gives it to the memberships that may link.
 */
export const IDENTITY_LINK_GRANT = "runtime:identity-link";

/** The world roles a role claim may name; any other value of the `role` fact is ignored. */
export const WORLD_ROLES = ["owner", "player"] as const;
export type WorldRole = (typeof WORLD_ROLES)[number];

/**
 * The caller's roles: the membership's, with the role its token's `role` fact names. `owner` comes
 * from the world's owner list (a membership holding `owner`) or from the claim; the owner list wins
 * over a `player` claim, and an actor membership never takes a role from a claim.
 */
export function callerRoles(stored: readonly RoleId[], claimed: string | undefined): RoleId[] {
  const roles = stored.map(String);
  if (claimed !== "owner" && claimed !== "player") return [...stored];
  if (roles.includes("actor") || roles.includes("owner") || roles.includes(claimed))
    return [...stored];
  return [
    ...stored.filter((role) => claimed !== "owner" || String(role) !== "player"),
    decodeOpaqueId(claimed, "RoleId"),
  ];
}

export interface RuntimeAuthorizationScope {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
}

export interface WorkspaceAuthorization {
  readonly principalId: PrincipalId;
  readonly tenantId: TenantId;
  readonly membershipId: WorkspaceMembershipId;
  readonly roles: readonly RoleId[];
  readonly grants: readonly GrantRef[];
}

/** Validated request metadata, separate from membership authority. */
export interface RuntimeAuthorizationMetadata {
  /** Town rights to start, list or enter private worlds follow the credential. */
  readonly privateEntry?: boolean;
  readonly correlationId: CorrelationId;
}

/** Management-owned administrative membership; absent for visitors. Never inferred from provider claims. */
export interface WorkspaceAuthorizationPort {
  resolveWorkspace(
    principalId: PrincipalId,
    tenantId: TenantId,
    metadata?: RuntimeAuthorizationMetadata,
  ): Promise<WorkspaceAuthorization | undefined>;
}

export interface WorldAuthorization extends RuntimeAuthorizationScope {
  /** The stable principal of the person this account continues as in this world. */
  readonly playerPrincipalId?: PrincipalId;
  /** A guest credential whose person now plays through an account. */
  readonly guestSignedIn?: boolean;
  readonly principalId: PrincipalId;
  /** Never set on a live membership: a banned one is a `BannedWorldMembership`. */
  readonly banned?: never;
  readonly membershipId: WorldMembershipId;
  readonly personaId: WorldPersonaId;
  readonly roles: readonly RoleId[];
  readonly grants: readonly GrantRef[];
  readonly privacyCeiling: PrivacyCeiling;
}

/**
 * A banned membership: world state that refuses the principal whatever token arrives. It carries no
 * roles, grants, persona or ceiling, so no caller can build a context from it by mistake; a caller
 * reading `grants` or `personaId` must first rule the ban out.
 */
export interface BannedWorldMembership extends RuntimeAuthorizationScope {
  readonly principalId: PrincipalId;
  readonly membershipId: WorldMembershipId;
  readonly banned: true;
}

/** Read-only runtime authority over already committed participation facts. */
export interface WorldAuthorizationPort {
  resolveWorld(
    principalId: PrincipalId,
    scope: RuntimeAuthorizationScope,
    metadata?: RuntimeAuthorizationMetadata,
  ): Promise<WorldAuthorization | BannedWorldMembership | undefined>;
}

/** What a refused authorization resolved, recorded as a deny AuthorityDecision's inputs. */
export interface RuntimeAuthorizationDenial {
  readonly reasonCode: "world-participation-absent" | "runtime-grant-missing";
  readonly inputs: AuthorityDecisionInputs;
}

export class AuthorizationRefusedError extends Error {
  override readonly name = "AuthorizationRefusedError";

  /**
   * Present when the refusal rests on consistent authority facts for the requested scope, so it can
   * be recorded. Absent when an authority source contradicted the request; such refusals are not
   * recorded.
   */
  readonly denial?: RuntimeAuthorizationDenial;

  constructor(message: string, denial?: RuntimeAuthorizationDenial) {
    super(message);
    if (denial !== undefined) this.denial = denial;
  }
}

/**
 * Authentication: maps a verified provider identity to its principal, or refuses as
 * `unmapped-identity`, as a token whose link is revoked is refused, so a connection ticket issued
 * before the revocation is refused at the join with the same reason.
 */
export async function resolveRuntimePrincipal(
  identity: VerifiedExternalIdentity,
  mapping: PrincipalMappingPort,
): Promise<PrincipalId> {
  const principalId = await mapping.resolvePrincipal(identity);
  if (principalId === undefined) throw new TokenRefusedError("unmapped-identity");
  return principalId;
}

/** Authorization of an authenticated principal for one runtime scope. */
export async function authorizeRuntimePrincipal(
  identity: VerifiedExternalIdentity,
  principalId: PrincipalId,
  scope: RuntimeAuthorizationScope,
  ports: {
    readonly workspace: WorkspaceAuthorizationPort;
    readonly world: WorldAuthorizationPort;
  },
  requiredGrant = "runtime:no-op",
  metadata?: RuntimeAuthorizationMetadata,
): Promise<Caller> {
  const authentication: CallerAuthentication = {
    method: "issuer-token",
    ...identity.authentication,
  };
  const callerKind = identity.callerKind ?? "person";
  const workspace = await ports.workspace.resolveWorkspace(principalId, scope.tenantId, metadata);
  const world = await ports.world.resolveWorld(
    principalId,
    scope,
    requiredGrant === "runtime:private-world-entry" && metadata
      ? { ...metadata, privateEntry: true }
      : metadata,
  );
  if (
    (workspace !== undefined &&
      (workspace.principalId !== principalId || workspace.tenantId !== scope.tenantId)) ||
    (world !== undefined &&
      (world.principalId !== principalId ||
        world.tenantId !== scope.tenantId ||
        world.worldId !== scope.worldId ||
        world.timelineId !== scope.timelineId ||
        world.spaceId !== scope.spaceId))
  )
    throw new AuthorizationRefusedError("runtime scope or grant refused");
  if (world?.banned === true) throw new TokenRefusedError("membership-banned");
  if (world === undefined)
    throw new AuthorizationRefusedError("runtime scope or grant refused", {
      reasonCode: "world-participation-absent",
      inputs: {
        principalId,
        roles: [],
        grants: [],
        privacyCeiling: NO_PRIVACY_CEILING,
        callerKind,
        authentication,
      },
    });
  if (world.guestSignedIn) throw new TokenRefusedError("guest-signed-in");
  const roles = callerRoles(world.roles, identity.facts.role);
  if (
    !(
      requiredGrant === "runtime:moderation-review" && world.roles.some((role) => role === "owner")
    ) &&
    !world.grants.some(
      (grant) =>
        grant === requiredGrant ||
        (requiredGrant === "runtime:world-copy" &&
          (grant === "runtime:world-command" || grant === "runtime:world-author")) ||
        (requiredGrant === "runtime:private-world-entry" && grant === "runtime:world-command"),
    )
  )
    throw new AuthorizationRefusedError("runtime scope or grant refused", {
      reasonCode: "runtime-grant-missing",
      inputs: {
        principalId,
        worldMembershipId: world.membershipId,
        personaId: world.personaId,
        roles,
        grants: world.grants,
        privacyCeiling: world.privacyCeiling,
        callerKind,
        authentication,
      },
    });
  return {
    principalId: world.playerPrincipalId ?? principalId,
    externalIdentityId: identity.externalIdentityId,
    ...(workspace === undefined ? {} : { workspaceMembershipId: workspace.membershipId }),
    worldMembershipId: world.membershipId,
    personaId: world.personaId,
    // Administrative roles do not grant in-world capabilities; a role claim names a role, never a grant.
    roles,
    grants: world.grants,
    privacyCeiling: world.privacyCeiling,
    callerKind,
    facts: identity.facts,
    authentication,
  };
}

export async function resolveRuntimeAuthorization(
  identity: VerifiedExternalIdentity,
  scope: RuntimeAuthorizationScope,
  ports: {
    readonly mapping: PrincipalMappingPort;
    readonly workspace: WorkspaceAuthorizationPort;
    readonly world: WorldAuthorizationPort;
  },
): Promise<Caller> {
  const principalId = await resolveRuntimePrincipal(identity, ports.mapping);
  return authorizeRuntimePrincipal(identity, principalId, scope, ports);
}
