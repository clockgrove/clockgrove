import type {
  BannedWorldMembership,
  RuntimeAuthorizationScope,
  VerifiedExternalIdentity,
  WorkspaceAuthorization,
  WorldAuthorization,
} from "@clockgrove/application";
import type { PrincipalId } from "@clockgrove/contracts";

import { now } from "./clock.js";

/** How long a caller's resolved identity and authority are remembered, at most (issue 1970). */
export const CALLER_AUTHORITY_TTL_MS = 30_000;
/** How many remembered entries an isolate holds; the oldest goes first. */
export const CALLER_AUTHORITY_ENTRIES = 1_000;

/** A token's verified identity and its principal. */
export interface RememberedIdentity {
  readonly identity: VerifiedExternalIdentity;
  readonly principalId: PrincipalId;
}

/** The authority facts one scope resolved, read under the membership stamp `standing`. */
export interface RememberedAuthority {
  readonly workspace: WorkspaceAuthorization | undefined;
  readonly world: WorldAuthorization | BannedWorldMembership | undefined;
}

type Entry =
  | { readonly kind: "identity"; readonly expiresAt: number; readonly value: RememberedIdentity }
  | {
      readonly kind: "authority";
      readonly expiresAt: number;
      readonly standing: string;
      readonly value: RememberedAuthority;
    };

/** One map per isolate; a key always starts with the digest of its partition and token. */
const entries = new Map<string, Entry>();

/**
 * What the Worker remembers of who is asking (issue 1970): a token's identity and principal, and per
 * scope the workspace and world facts resolved for it with the membership stamp they were read
 * under. Never the token itself: a caller is the SHA-256 of the partition and the token. An entry
 * lives until the earlier of its token's expiry and `CALLER_AUTHORITY_TTL_MS`, by the runtime clock.
 * The partition names the composition's databases, so worlds on different databases share nothing.
 */
export class CallerAuthorityMemory {
  constructor(private readonly partition: string) {}

  /** The caller's key for a bearer token. */
  async caller(credential: string): Promise<string> {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${this.partition}\u0000${credential}`),
    );
    return Array.from(new Uint8Array(digest), (octet) => octet.toString(16).padStart(2, "0")).join(
      "",
    );
  }

  identity(caller: string): RememberedIdentity | undefined {
    const entry = live(`${caller}|identity`);
    return entry?.kind === "identity" ? entry.value : undefined;
  }

  rememberIdentity(caller: string, value: RememberedIdentity): void {
    remember(`${caller}|identity`, {
      kind: "identity",
      expiresAt: until(value.identity.authentication.expiresAt),
      value,
    });
  }

  /** The scope's facts, only if they were resolved under the same stamp. */
  authority(
    caller: string,
    scope: RuntimeAuthorizationScope,
    standing: string,
  ): RememberedAuthority | undefined {
    const entry = live(authorityKey(caller, scope));
    return entry?.kind === "authority" && entry.standing === standing ? entry.value : undefined;
  }

  rememberAuthority(
    caller: string,
    scope: RuntimeAuthorizationScope,
    standing: string,
    tokenExpiresAt: number,
    value: RememberedAuthority,
  ): void {
    remember(authorityKey(caller, scope), {
      kind: "authority",
      expiresAt: until(tokenExpiresAt),
      standing,
      value,
    });
  }
}

function authorityKey(caller: string, scope: RuntimeAuthorizationScope): string {
  return `${caller}|authority|${JSON.stringify([scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId])}`;
}

function until(tokenExpiresAt: number): number {
  return Math.min(tokenExpiresAt, now() + CALLER_AUTHORITY_TTL_MS);
}

function live(key: string): Entry | undefined {
  const entry = entries.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt > now()) return entry;
  entries.delete(key);
  return undefined;
}

function remember(key: string, entry: Entry): void {
  if (entry.expiresAt <= now()) return;
  entries.delete(key);
  entries.set(key, entry);
  for (const oldest of entries.keys()) {
    if (entries.size <= CALLER_AUTHORITY_ENTRIES) break;
    entries.delete(oldest);
  }
}
