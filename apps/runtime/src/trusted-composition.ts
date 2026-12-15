import {
  AuthenticationRefusedError,
  type AuthProviderPort,
  authorizeRuntimePrincipal,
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

import type { IssuedToken, TokenVerifierPort } from "./trusted-issuers.js";
import type { RuntimeRequestAuthenticator } from "./worker.js";

export interface RuntimeAuthenticationDependencies {
  /** The composed provider verifies tokens too; a provider without `verifyToken` trusts no issuer. */
  readonly provider: AuthProviderPort & Partial<TokenVerifierPort>;
  readonly mapping: PrincipalMappingPort;
  readonly workspace: WorkspaceAuthorizationPort;
  readonly world: WorldAuthorizationPort;
  readonly physicalWorld?: WorldAuthorizationPort;
  readonly physicalReadWorld?: WorldAuthorizationPort;
  /** Recorded private branch data is read under its own committed membership and ceiling. */
  readonly recordedReadWorld?: WorldAuthorizationPort;
  /** Conversation authority comes from the active branch’s own committed membership. */
  readonly conversationWorld?: WorldAuthorizationPort;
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

  /**
   * Each identification's mapping read again once its body has arrived, keyed by the verified
   * identity object that identification returned (spreads of the request keep it).
   */
  private readonly remapped = new WeakMap<VerifiedExternalIdentity, Promise<void>>();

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
   * decoded from the body, after which the principal mapping is read again. Never resolves world
   * authority.
   */
  async identify(request: Request): Promise<IdentifiedRuntimeRequest> {
    return this.identifyWith(request, () => request.clone().json());
  }

  /**
   * `identify` with the body read by `readBody`, called once the session is verified, so a route that
   * bounds its body reads and parses it only once, and never for an unauthenticated caller.
   */
  async identifyWith(
    request: Request,
    readBody: () => Promise<unknown>,
  ): Promise<IdentifiedRuntimeRequest> {
    const identity = await this.verifiedIdentity(request);
    // Mapped before the body, whose read lasts as long as the caller sends it; the mapping is read
    // again once the body has arrived (`afterBody`), so a link or principal revoked meanwhile still
    // refuses this request.
    const principal = await this.principalOf(request, identity);
    const body: unknown = await readBody();
    if (typeof body !== "object" || body === null)
      throw new AuthenticationRefusedError("scope required");
    const input = body as Record<string, unknown>;
    const scope = {
      tenantId: decodeOpaqueId(input.tenantId, "TenantId"),
      worldId: decodeOpaqueId(input.worldId, "WorldId"),
      timelineId: decodeOpaqueId(input.timelineId, "TimelineId"),
      spaceId: decodeOpaqueId(input.spaceId, "SpaceId"),
    };
    this.afterBody(identity, principal.principalId);
    return { ...principal, scope, commandId: input.commandId };
  }

  /**
   * Starts the mapping's second read without waiting for it: `authorize` waits for it beside its own
   * reads, and `confirmIdentified` before any answer given without authorization. A copy of the
   * identity carries no principal from its link read, so Management is read afresh.
   */
  private afterBody(identity: VerifiedExternalIdentity, principalId: PrincipalId): void {
    const check = resolveRuntimePrincipal({ ...identity }, this.dependencies.mapping).then(
      (current) => {
        if (current !== principalId) throw new TokenRefusedError("unmapped-identity");
      },
    );
    // Awaited later, or never when the request ends first (a malformed input).
    check.catch(() => undefined);
    this.remapped.set(identity, check);
  }

  /**
   * Refuses, as the mapping would have, when the identification's link or principal was revoked
   * while its body arrived. Call it before answering from `identified` without `authorize`.
   */
  async confirmIdentified(identified: AuthenticatedRuntimePrincipal): Promise<void> {
    await this.remapped.get(identified.identity);
  }

  /**
   * A route's failure, or the mapping's refusal ahead of it when the identification's link or
   * principal was revoked while its body arrived.
   */
  async refusedAfterBody(
    identified: AuthenticatedRuntimePrincipal | undefined,
    error: unknown,
  ): Promise<unknown> {
    if (identified === undefined || error instanceof AuthenticationRefusedError) return error;
    try {
      await this.confirmIdentified(identified);
    } catch (refusal) {
      return refusal;
    }
    return error;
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

  private async verifiedIdentity(request: Request): Promise<VerifiedExternalIdentity> {
    const credential = request.headers.get("authorization");
    if (credential === null || !/^Bearer \S+$/u.test(credential)) {
      throw new AuthenticationRefusedError("session credential required");
    }
    return this.dependencies.provider.authenticate(credential.slice(7));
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

  /** Authorization: refuses with AuthorizationRefusedError, carrying its denial when recordable. */
  async authorize(
    identified: IdentifiedRuntimeRequest,
    metadata?: RuntimeRequestMetadata,
    requiredGrant = "runtime:no-op",
    branchUse?: "command" | "read" | "recorded-read" | "conversation" | "usage-callback",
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
    // The mapping's second read runs beside the workspace and World reads; its refusal comes first,
    // as the mapping's own did before authorization.
    const [mapped, authorized] = await Promise.allSettled([
      this.confirmIdentified(identified),
      authorizeRuntimePrincipal(
        identified.identity,
        identified.principalId,
        identified.scope,
        branchWorld === undefined
          ? this.dependencies
          : { workspace: this.dependencies.workspace, world: branchWorld },
        requiredGrant,
        requestMetadata,
      ),
    ]);
    if (mapped.status === "rejected") throw mapped.reason;
    if (authorized.status === "rejected") throw authorized.reason;
    const authority = authorized.value;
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

/**
 * An authentication refusal's body. A refused token names its reason (`token-expired`,
 * `unknown-issuer`, `membership-banned`...) so a client can tell a stale token from a foreign one.
 */
export function authenticationRefusalBody(error: unknown): {
  error: "authentication_refused";
  reason?: string;
} {
  return error instanceof TokenRefusedError
    ? { error: "authentication_refused", reason: error.reason }
    : { error: "authentication_refused" };
}
