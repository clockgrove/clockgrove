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

import { type CallerTarget, type CheckedCaller, callerWorld } from "@clockgrove/persistence";
import { isGuestCredentialPrincipal } from "./guest-shared.js";

import { readBoundedJson } from "./routes/requests.js";
import {
  checkedCaller,
  type IssuedToken,
  identityWorldGone,
  type TokenVerifierPort,
  TrustedIssuers,
} from "./trusted-issuers.js";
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
  readonly checkCaller?: (
    issuer: string,
    subject: string,
    target: CallerTarget,
  ) => Promise<CheckedCaller | undefined>;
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
  readonly ticketCaller?: CheckedCaller;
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
   * decoded between verification and principal mapping. Reads membership facts before the handler chooses its grant.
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
    const provider = this.dependencies.provider;
    if (!inspection && this.dependencies.checkCaller && provider instanceof TrustedIssuers) {
      let body!: ReturnType<typeof scopeOf>;
      const identity = await provider.authenticate(bearer(request), async () => {
        body = scopeOf(await readBody());
        const path = new URL(request.url).pathname;
        return {
          scope: body.scope,
          mediaSend: path === "/v1/runtime/media/send",
          requestId:
            typeof body.commandId === "string"
              ? decodeOpaqueId(body.commandId, "CommandId")
              : undefined,
          correlationId: request.headers.has("x-correlation-id")
            ? decodeOpaqueId(request.headers.get("x-correlation-id"), "CorrelationId")
            : undefined,
          activity:
            path === "/v1/runtime/private-worlds/start" ||
            path === "/v1/runtime/private-worlds/enter"
              ? "private"
              : "list",
        };
      });
      return { ...(await this.principalOf(request, identity)), ...body };
    }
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
   * `identify` for an identity already verified another way (a scene stream's connection ticket):
   * the same principal mapping, with the scope the caller decoded and no command.
   */
  async identifyVerified(
    request: Request,
    identity: VerifiedExternalIdentity,
    scope: RuntimeAuthorizationScope,
  ): Promise<IdentifiedRuntimeRequest> {
    if (this.dependencies.checkCaller) {
      const { tokenSubject, authentication } = identity;
      const current =
        tokenSubject &&
        (await this.dependencies.checkCaller(authentication.issuer, tokenSubject, {
          scope,
          activity: "play",
        }));
      if (!current || current.externalIdentityId !== identity.externalIdentityId)
        throw new TokenRefusedError("unmapped-identity");
      return {
        identity,
        ticketCaller: current,
        principalId: current.principalId,
        scope,
        commandId: undefined,
        correlationHeader: request.headers.get("x-correlation-id"),
      };
    }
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
   * A guest whose private world no longer exists is told so instead.
   */
  async authorize(
    identified: IdentifiedRuntimeRequest,
    metadata?: RuntimeRequestMetadata,
    requiredGrant?: string,
    branchUse?: BranchUse,
  ): Promise<TrustedExecutionContext> {
    try {
      return await this.resolveAuthority(identified, metadata, requiredGrant, branchUse);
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
    const check = this.dependencies.checkCaller;
    let caller = identified.ticketCaller ?? checkedCaller(identified.identity);
    const scope = identified.scope;
    if (check) {
      const prior = caller?.scope;
      if (
        !prior ||
        prior.tenantId !== scope.tenantId ||
        prior.worldId !== scope.worldId ||
        prior.timelineId !== scope.timelineId ||
        prior.spaceId !== scope.spaceId
      ) {
        const { authentication, tokenSubject } = identified.identity;
        if (!tokenSubject) throw new AuthenticationRefusedError("missing subject");
        caller = await check(authentication.issuer, tokenSubject, {
          scope,
          ...requestMetadata,
          activity:
            requiredGrant !== "runtime:private-world-entry"
              ? "play"
              : branchUse === "read"
                ? "list"
                : "private",
        });
      }
      if (
        !caller ||
        caller.externalIdentityId !== identified.identity.externalIdentityId ||
        caller.principalId !== identified.principalId
      )
        throw new TokenRefusedError("unmapped-identity");
    }
    const facts = caller;
    const ports = facts
      ? {
          workspace: { resolveWorkspace: async () => facts.workspace },
          world: {
            resolveWorld: async () =>
              callerWorld(
                facts,
                branchWorld ? branchUse : undefined,
                requiredGrant === "runtime:private-world-entry",
              ),
          },
        }
      : { workspace: this.dependencies.workspace, world: branchWorld ?? this.dependencies.world };
    const authority = await authorizeRuntimePrincipal(
      identified.identity,
      identified.principalId,
      identified.scope,
      ports,
      requiredGrant,
      requestMetadata,
    );
    // A town guest with command access lists joined worlds under ordinary town admission.
    const privateEntry =
      requiredGrant === "runtime:private-world-entry" &&
      !(
        branchUse === "read" && authority.grants.some((grant) => grant === "runtime:world-command")
      );
    if (facts?.refusal === "guest-signed-in" && !privateEntry)
      throw new TokenRefusedError("guest-signed-in");
    if (facts?.refusal && facts.refusal !== "guest-signed-in")
      throw new AuthenticationRefusedError("guest place unavailable");
    if (
      !facts &&
      isGuestCredentialPrincipal(identified.principalId) &&
      this.dependencies.guestActivity
    ) {
      const { authentication, tokenSubject } = identified.identity;
      if (!tokenSubject) throw new AuthenticationRefusedError("missing guest subject");
      const activity = this.dependencies.guestActivity;
      const destination = {
        ...identified.scope,
        activityOnly: true,
        privateEntry,
      };
      const place = await activity(authentication.issuer, tokenSubject, destination);
      if (place === "guest-signed-in") throw new TokenRefusedError(place);
      if (typeof place === "string" || place.principalId !== identified.principalId)
        throw new AuthenticationRefusedError("guest place unavailable");
    }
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
