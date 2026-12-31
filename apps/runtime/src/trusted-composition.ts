import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  type AuthProviderPort,
  authorizeRuntimePrincipal,
  type IdentityLinkPort,
  type PrincipalMappingPort,
  type RuntimeAuthorizationScope,
  resolveRuntimePrincipal,
  TokenRefusedError,
  type VerifiedExternalIdentity,
  type WorkspaceAuthorizationPort,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import { type CorrelationId, decodeOpaqueId, type PrincipalId } from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";

import type { CallerAuthorityMemory, RememberedAuthority } from "./caller-authority.js";
import { isGuestCredentialPrincipal } from "./guest-shared.js";
import { playChecks } from "./play-caller.js";
import { readBoundedJson } from "./routes/requests.js";
import { type IssuedToken, identityWorldGone, type TokenVerifierPort } from "./trusted-issuers.js";
import type { RuntimeRequestAuthenticator } from "./worker.js";

export interface RuntimeAuthenticationDependencies {
  /** The composed provider verifies tokens too; a provider without `verifyToken` trusts no issuer. */
  readonly provider: AuthProviderPort & Partial<TokenVerifierPort>;
  readonly mapping: PrincipalMappingPort;
  readonly guestActivity?: IdentityLinkPort["admitGuest"];
  readonly workspace: WorkspaceAuthorizationPort;
  readonly world: WorldAuthorizationPort;
  readonly physicalWorld?: WorldAuthorizationPort;
  readonly physicalReadWorld?: WorldAuthorizationPort;
  /** Recorded private branch data is read under its own committed membership and ceiling. */
  readonly recordedReadWorld?: WorldAuthorizationPort;
  /** Conversation authority comes from the active branch’s own committed membership. */
  readonly conversationWorld?: WorldAuthorizationPort;
  /** Who is asking, remembered for world acts (issue 1970); absent, every act resolves afresh. */
  readonly memory?: CallerAuthorityMemory;
  readonly codeVersion: string;
  readonly requestMetadata: (commandId: string) => {
    readonly requestId: string;
    readonly correlationId: CorrelationId;
  };
}

/** An authenticated principal: a verified identity mapped to its principal, with no scope. */
export interface AuthenticatedRuntimePrincipal {
  readonly identity: VerifiedExternalIdentity;
  readonly principalId: PrincipalId;
  readonly correlationHeader: string | null;
  /** The remembered caller's key (a digest of its token), set only by `identifyAct`. */
  readonly caller?: string;
  /** The identity and principal came from memory, not from the token and Management just now. */
  readonly remembered?: true;
}

/** An authenticated request: a verified identity mapped to its principal, before authorization. */
export interface IdentifiedRuntimeRequest extends AuthenticatedRuntimePrincipal {
  readonly scope: RuntimeAuthorizationScope;
  readonly commandId: unknown;
}

export interface RuntimeRequestMetadata {
  readonly requestId: string;
  readonly correlationId: CorrelationId;
}

/** Sole production composition step. No fallback identity or test credentials. */
export class TrustedRuntimeRequestAuthenticator implements RuntimeRequestAuthenticator {
  constructor(private readonly dependencies: RuntimeAuthenticationDependencies) {}

  async authenticate(request: Request): Promise<TrustedExecutionContext> {
    return this.authorize(await this.identify(request));
  }

  /**
   * Authentication only: the bearer session, verified by the provider and mapped to its principal.
   * Reads no request body and resolves no world authority; refuses with AuthenticationRefusedError.
   */
  async authenticatePrincipal(request: Request): Promise<AuthenticatedRuntimePrincipal> {
    return this.principalOf(request, await this.verifiedIdentity(request));
  }

  /**
   * Authentication with the request's scope: the steps of `authenticatePrincipal`, with the scope
   * decoded between verification and principal mapping. Never resolves world authority.
   */
  async identify(request: Request): Promise<IdentifiedRuntimeRequest> {
    return this.identifyWith(request, () => readBoundedJson(request.clone()));
  }

  /**
   * `identify` with the body read by `readBody`, called once the session is verified, so a route that
   * bounds its body reads and parses it only once, and never for an unauthenticated caller.
   */
  async identifyWith(
    request: Request,
    readBody: () => Promise<unknown>,
    inspection?: import("./inspection-outcomes.js").InspectionOutcome,
  ): Promise<IdentifiedRuntimeRequest> {
    const identity = await this.verifiedIdentity(request);
    if (inspection) {
      const principal = await this.principalOf(request, identity);
      inspection.principalId = principal.principalId;
      const body = await readBody();
      inspection.target(body);
      return { ...principal, ...scopeOf(body) };
    }
    const { scope, commandId } = scopeOf(await readBody());
    return { ...(await this.principalOf(request, identity)), scope, commandId };
  }

  /**
   * `identify` for a world act: the token's identity and principal are remembered (issue 1970) for
   * at most `CALLER_AUTHORITY_TTL_MS` and never past the token's expiry, so a repeated act from the
   * same token verifies and maps nothing; a guest's is verified each time. Pass the act's
   * membership stamp to `authorize`.
   */
  async identifyAct(
    request: Request,
    readBody: () => Promise<unknown> = () => readBoundedJson(request.clone()),
  ): Promise<IdentifiedRuntimeRequest> {
    const memory = this.dependencies.memory;
    if (memory === undefined || playChecks()) return this.identifyWith(request, readBody);
    const caller = await memory.caller(bearer(request));
    const known = memory.identity(caller);
    if (known === undefined) {
      const identified = await this.identifyWith(request, readBody);
      // A guest can end a token (issue 2087), which only its issuer knows: ask it every time.
      if (!isGuestCredentialPrincipal(identified.principalId))
        memory.rememberIdentity(caller, {
          identity: identified.identity,
          principalId: identified.principalId,
        });
      return { ...identified, caller };
    }
    const { scope, commandId } = scopeOf(await readBody());
    return {
      identity: known.identity,
      principalId: known.principalId,
      correlationHeader: request.headers.get("x-correlation-id"),
      caller,
      remembered: true,
      scope,
      commandId,
    };
  }

  /**
   * `identify` for an identity already verified another way (a scene stream's connection ticket):
   * the same principal mapping, with the scope the caller decoded and no command.
   */
  async identifyVerified(
    request: Request,
    identity: VerifiedExternalIdentity,
    scope: RuntimeAuthorizationScope,
  ): Promise<IdentifiedRuntimeRequest> {
    return { ...(await this.principalOf(request, identity)), scope, commandId: undefined };
  }

  /** A token checked by the world's trusted issuers alone, linked or not; refuses with its reason. */
  async verifyToken(credential: string): Promise<IssuedToken> {
    const provider = this.dependencies.provider;
    if (provider.verifyToken === undefined) throw new TokenRefusedError("unknown-issuer");
    return provider.verifyToken(credential);
  }

  /** Whether the private world a verified guest token plays in no longer exists. */
  async worldGone(token: IssuedToken): Promise<boolean> {
    return (await this.dependencies.provider.worldGone?.(token)) ?? false;
  }

  private async verifiedIdentity(request: Request): Promise<VerifiedExternalIdentity> {
    return this.dependencies.provider.authenticate(bearer(request));
  }

  private async principalOf(
    request: Request,
    identity: VerifiedExternalIdentity,
  ): Promise<AuthenticatedRuntimePrincipal> {
    return {
      identity,
      principalId: await resolveRuntimePrincipal(identity, this.dependencies.mapping),
      correlationHeader: request.headers.get("x-correlation-id"),
    };
  }

  /** The request's trusted metadata. Call it once per request and reuse the result. */
  metadata(identified: IdentifiedRuntimeRequest): RuntimeRequestMetadata {
    const metadata = this.dependencies.requestMetadata(
      decodeOpaqueId(identified.commandId, "CommandId"),
    );
    return {
      requestId: metadata.requestId,
      correlationId:
        identified.correlationHeader === null
          ? metadata.correlationId
          : decodeOpaqueId(identified.correlationHeader, "CorrelationId"),
    };
  }

  /**
   * Authorization: refuses with AuthorizationRefusedError, carrying its denial when recordable.
   * `standing` is the caller's membership stamp the act's own question read (`askForWorldAct`):
   * for a caller from `identifyAct`, facts resolved for the same scope and branch use under the same
   * stamp are reused, and any other stamp resolves afresh, mapping a remembered identity again.
   * Every check below runs either way.
   * A guest whose private world no longer exists is told so instead.
   */
  async authorize(
    identified: IdentifiedRuntimeRequest,
    metadata?: RuntimeRequestMetadata,
    requiredGrant?: string,
    branchUse?: BranchUse,
    standing?: string,
  ): Promise<TrustedExecutionContext> {
    try {
      return await this.resolveAuthority(identified, metadata, requiredGrant, branchUse, standing);
    } catch (error) {
      if (
        (error instanceof AuthorizationRefusedError ||
          error instanceof AuthenticationRefusedError) &&
        (await identityWorldGone(identified.identity))
      )
        throw new TokenRefusedError("world-gone");
      throw error;
    }
  }

  private async resolveAuthority(
    identified: IdentifiedRuntimeRequest,
    metadata?: RuntimeRequestMetadata,
    requiredGrant = "runtime:no-op",
    branchUse?: BranchUse,
    standing?: string,
  ): Promise<TrustedExecutionContext> {
    const requestMetadata = metadata ?? this.metadata(identified);
    const person = (identified.identity.callerKind ?? "person") === "person";
    const readers = {
      command: person ? this.dependencies.physicalWorld : undefined,
      read: person ? this.dependencies.physicalReadWorld : undefined,
      "recorded-read": this.dependencies.recordedReadWorld,
      conversation: this.dependencies.conversationWorld,
      // Callback registration checks the registrar’s own active branch membership and grants.
      "usage-callback": person ? this.dependencies.conversationWorld : undefined,
    };
    const branchWorld =
      identified.scope.timelineId.startsWith("branch:") && branchUse !== undefined
        ? readers[branchUse]
        : undefined;
    const memory = this.dependencies.memory;
    const caller = identified.caller;
    const remembering = memory !== undefined && caller !== undefined && standing !== undefined;
    const known = remembering
      ? memory.authority(caller, identified.scope, branchUse, standing)
      : undefined;
    // A remembered identity whose authority is not confirmed by this act's stamp is mapped again,
    // so a revoked identity link or principal refuses the act at once, as a fresh token would.
    if (known === undefined && identified.remembered === true && caller !== undefined) {
      const principalId = await resolveRuntimePrincipal(
        identified.identity,
        this.dependencies.mapping,
      ).catch((error: unknown) => {
        memory?.forget(caller);
        throw error;
      });
      if (principalId !== identified.principalId) {
        memory?.forget(caller);
        throw new TokenRefusedError("unmapped-identity");
      }
    }
    const checks = playChecks();
    const { workspace } = this.dependencies;
    const world = branchWorld ?? this.dependencies.world;
    const base: { workspace: WorkspaceAuthorizationPort; world: WorldAuthorizationPort } = checks
      ? {
          workspace: {
            resolveWorkspace: (principal, tenant, metadata) =>
              checks.workspace([principal, tenant], () =>
                workspace.resolveWorkspace(principal, tenant, metadata),
              ),
          },
          world: {
            resolveWorld: (principal, scope, metadata) =>
              checks.membership(
                [
                  principal,
                  scope.tenantId,
                  scope.worldId,
                  scope.timelineId,
                  scope.spaceId,
                  branchWorld ? branchUse : undefined,
                  metadata?.privateEntry,
                ],
                () => world.resolveWorld(principal, scope, metadata),
              ),
          },
        }
      : { workspace, world };
    const resolved: { -readonly [Key in keyof RememberedAuthority]?: RememberedAuthority[Key] } =
      {};
    const ports =
      known !== undefined
        ? {
            workspace: { resolveWorkspace: async () => known.workspace },
            world: { resolveWorld: async () => known.world },
          }
        : remembering
          ? {
              workspace: {
                resolveWorkspace: async (
                  ...args: Parameters<WorkspaceAuthorizationPort["resolveWorkspace"]>
                ) => (resolved.workspace = await base.workspace.resolveWorkspace(...args)),
              },
              world: {
                resolveWorld: async (...args: Parameters<WorldAuthorizationPort["resolveWorld"]>) =>
                  (resolved.world = await base.world.resolveWorld(...args)),
              },
            }
          : base;
    const authority = await authorizeRuntimePrincipal(
      identified.identity,
      identified.principalId,
      identified.scope,
      ports,
      requiredGrant,
      requestMetadata,
    );
    // A still-valid bearer can act without calling join again. Even a cached authorization
    // needs a current place, and refreshing it must never grant another membership.
    if (isGuestCredentialPrincipal(identified.principalId) && this.dependencies.guestActivity) {
      const { authentication, tokenSubject } = identified.identity;
      if (!tokenSubject) throw new AuthenticationRefusedError("missing guest subject");
      const activity = this.dependencies.guestActivity;
      const destination = {
        ...identified.scope,
        activityOnly: true,
        // A town-only guest lists joined worlds under ordinary town admission.
        privateEntry:
          requiredGrant === "runtime:private-world-entry" &&
          !(
            branchUse === "read" &&
            authority.grants.some((grant) => grant === "runtime:world-command")
          ),
      };
      const confirm = () => activity(authentication.issuer, tokenSubject, destination);
      const place = await (checks?.activity(
        [
          authentication.issuer,
          tokenSubject,
          destination.tenantId,
          destination.worldId,
          destination.timelineId,
          destination.privateEntry,
        ],
        confirm,
      ) ?? confirm());
      if (place === "guest-signed-in") throw new TokenRefusedError(place);
      if (typeof place === "string" || place.principalId !== identified.principalId)
        throw new AuthenticationRefusedError("guest place unavailable");
    }
    // Only an authorized answer is remembered; a refusal resolves afresh next time.
    if (remembering && known === undefined && "world" in resolved)
      memory.rememberAuthority(
        caller,
        identified.scope,
        branchUse,
        standing,
        identified.identity.authentication.expiresAt,
        { workspace: resolved.workspace, world: resolved.world },
      );
    return constructTrustedExecutionContext({
      version: 1,
      ...identified.scope,
      ...authority,
      ...requestMetadata,
      codeVersion: this.dependencies.codeVersion,
      protocolVersion: 1,
    });
  }
}

function bearer(request: Request): string {
  const credential = request.headers.get("authorization");
  if (credential === null || !/^Bearer \S+$/u.test(credential))
    throw new AuthenticationRefusedError("session credential required");
  return credential.slice(7);
}

function scopeOf(body: unknown): { scope: RuntimeAuthorizationScope; commandId: unknown } {
  if (typeof body !== "object" || body === null)
    throw new AuthenticationRefusedError("scope required");
  const input = body as Record<string, unknown>;
  return {
    scope: {
      tenantId: decodeOpaqueId(input.tenantId, "TenantId"),
      worldId: decodeOpaqueId(input.worldId, "WorldId"),
      timelineId: decodeOpaqueId(input.timelineId, "TimelineId"),
      spaceId: decodeOpaqueId(input.spaceId, "SpaceId"),
    },
    commandId: input.commandId,
  };
}

type BranchUse = "command" | "read" | "recorded-read" | "conversation" | "usage-callback";

export const WORLD_GONE =
  "This world is gone and cannot be brought back. Start a new one without this token.";

const isWorldGone = (error: unknown) =>
  error instanceof TokenRefusedError && error.reason === "world-gone";

export const authenticationRefusalStatus = (error: unknown) => (isWorldGone(error) ? 410 : 401);

/**
 * An authentication refusal's body. A refused token names its reason (`token-expired`,
 * `unknown-issuer`, `membership-banned`...) so a client can tell a stale token from a foreign one.
 */
export function authenticationRefusalBody(error: unknown): {
  error: "authentication_refused" | "world-gone" | "guest-signed-in";
  reason?: string;
} {
  if (error instanceof TokenRefusedError && error.reason === "guest-signed-in")
    return { error: error.reason, reason: "This person now plays signed in." };
  if (isWorldGone(error)) return { error: "world-gone", reason: WORLD_GONE };
  return error instanceof TokenRefusedError
    ? { error: "authentication_refused", reason: error.reason }
    : { error: "authentication_refused" };
}
