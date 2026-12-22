import type {
  ExternalIdentityId,
  GrantRef,
  PrincipalId,
  RoleId,
  WorkspaceMembershipId,
  WorldMembershipId,
  WorldPersonaId,
} from "./ids.js";
import { decodeMediaKinds, type MediaKind } from "./media.js";
import type { PrivacyCeiling } from "./privacy.js";
import {
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  nonNegativeInteger,
  optional,
  record,
  string,
} from "./validation.js";

export const CALLER_KINDS = ["person", "service", "system"] as const;
export type CallerKind = (typeof CALLER_KINDS)[number];

/** The verified facts the engine reads about a caller; nothing else from a token travels inward. */
export const ENGINE_FACT_NAMES = ["role", "ageVerified", "region", "media"] as const;
export interface EngineFacts {
  readonly role?: string;
  readonly ageVerified?: boolean;
  readonly region?: string;
  /** The media kinds a trusted issuer's token grants. */
  readonly media?: readonly MediaKind[];
}

/** How and when a caller was authenticated. Times are milliseconds since the epoch. */
export type CallerAuthentication =
  | {
      readonly method: "issuer-token";
      readonly issuer: string;
      readonly authenticatedAt: number;
      readonly expiresAt: number;
    }
  | { readonly method: "system" };

/**
 * Who is acting, as the engine knows it past the edge. Authorization, commands, attribution and the
 * journal receive a Caller, never a token.
 */
export interface Caller {
  readonly principalId: PrincipalId;
  readonly externalIdentityId?: ExternalIdentityId;
  readonly workspaceMembershipId?: WorkspaceMembershipId;
  readonly worldMembershipId?: WorldMembershipId;
  readonly personaId?: WorldPersonaId;
  readonly roles: readonly RoleId[];
  readonly grants: readonly GrantRef[];
  readonly privacyCeiling: PrivacyCeiling;
  readonly callerKind: CallerKind;
  readonly facts: EngineFacts;
  readonly authentication: CallerAuthentication;
}

export function decodeCallerKind(value: unknown, path = "callerKind"): CallerKind {
  return literal(value, CALLER_KINDS, path);
}

export function decodeEngineFacts(value: unknown, path = "facts"): EngineFacts {
  const input = record(value, path);
  exactKeys(input, [], ENGINE_FACT_NAMES, path);
  const role = optional(input, "role", string, path);
  const ageVerified = optional(input, "ageVerified", boolean, path);
  const region = optional(input, "region", string, path);
  const media = optional(input, "media", decodeMediaKinds, path);
  return freeze({
    ...(role === undefined ? {} : { role }),
    ...(ageVerified === undefined ? {} : { ageVerified }),
    ...(region === undefined ? {} : { region }),
    ...(media === undefined ? {} : { media }),
  });
}

export function decodeCallerAuthentication(
  value: unknown,
  path = "authentication",
): CallerAuthentication {
  const input = record(value, path);
  const method = literal(input.method, ["issuer-token", "system"] as const, `${path}.method`);
  if (method === "system") {
    exactKeys(input, ["method"], [], path);
    return freeze({ method });
  }
  exactKeys(input, ["method", "issuer", "authenticatedAt", "expiresAt"], [], path);
  return freeze({
    method,
    issuer: string(input.issuer, `${path}.issuer`),
    authenticatedAt: nonNegativeInteger(input.authenticatedAt, `${path}.authenticatedAt`),
    expiresAt: nonNegativeInteger(input.expiresAt, `${path}.expiresAt`),
  });
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
}
