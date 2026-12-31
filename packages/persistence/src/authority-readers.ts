import type {
  IdentityLinkPort,
  PrincipalMappingPort,
  RuntimeAuthorizationMetadata,
  RuntimeAuthorizationScope,
  VerifiedExternalIdentity,
  WorkspaceAuthorizationPort,
  WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type BrowserScope,
  decodeBrowserScope,
  decodeOpaqueId,
  decodePrivacyCeiling,
  type PrincipalId,
} from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

/** Management lookup seam: raw SDK subject never enters application/domain contracts. */
export class PostgreSqlManagementReaders
  implements PrincipalMappingPort, WorkspaceAuthorizationPort, IdentityLinkPort
{
  constructor(private readonly client: PostgreSqlClient) {}

  /** Links an unlinked (issuer, subject) pair to a live principal through `link_identity`, recording its linker. */
  async linkIdentity(
    issuer: string,
    subject: string,
    principalId: PrincipalId,
    linkedBy: { readonly issuer: string; readonly subject: string },
  ): Promise<"linked" | "taken"> {
    const linked = await withClientTransaction(this.client, {}, async () => {
      const { rows } = await this.client.query(
        "SELECT clockgrove_management.link_identity($1, $2, $3, $4, $5, $6) AS linked",
        [
          issuer,
          subject,
          principalId,
          `identity-${crypto.randomUUID()}`,
          linkedBy.issuer,
          linkedBy.subject,
        ],
      );
      return (rows[0] as { linked?: unknown } | undefined)?.linked;
    });
    if (typeof linked !== "boolean") throw new Error("malformed identity link");
    return linked ? "linked" : "taken";
  }

  /** Identity is the pair (issuer, subject); a padded or empty half refuses. */
  async resolveIdentity(issuer: string, subject: string) {
    if (!issuer || !subject || issuer.trim() !== issuer || subject.trim() !== subject)
      return undefined;
    return read(this.client, { "lookup.issuer": issuer, "lookup.subject": subject }, async () => {
      const row = await one(
        this.client,
        `SELECT link.external_identity_id FROM clockgrove_management.identity_links link
        JOIN clockgrove_management.principals principal USING(principal_id)
        WHERE link.issuer = $1 AND link.subject = $2 AND link.revoked_at IS NULL AND principal.revoked_at IS NULL`,
        [issuer, subject],
      );
      return row === undefined
        ? undefined
        : decodeOpaqueId(row.external_identity_id, "ExternalIdentityId");
    });
  }

  async resolvePrincipal(identity: VerifiedExternalIdentity) {
    return read(this.client, { "lookup.identity": identity.externalIdentityId }, async () => {
      const row = await one(
        this.client,
        `SELECT link.principal_id FROM clockgrove_management.identity_links link
        JOIN clockgrove_management.principals principal USING(principal_id)
        WHERE link.external_identity_id = $1 AND link.revoked_at IS NULL AND principal.revoked_at IS NULL`,
        [identity.externalIdentityId],
      );
      return row === undefined ? undefined : decodeOpaqueId(row.principal_id, "PrincipalId");
    });
  }

  async resolveWorkspace(
    principalId: Parameters<WorkspaceAuthorizationPort["resolveWorkspace"]>[0],
    tenantId: Parameters<WorkspaceAuthorizationPort["resolveWorkspace"]>[1],
    metadata?: RuntimeAuthorizationMetadata,
  ) {
    return read(
      this.client,
      { ...attribution(metadata), "app.principal_id": principalId, "app.tenant_id": tenantId },
      async () => {
        const row = await one(
          this.client,
          `SELECT membership.* FROM clockgrove_management.workspace_memberships membership
        JOIN clockgrove_management.principals principal USING(principal_id)
        WHERE tenant_id = $1 AND membership.principal_id = $2 AND membership.revoked_at IS NULL AND principal.revoked_at IS NULL`,
          [tenantId, principalId],
        );
        if (row === undefined) return undefined;
        return {
          principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
          tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
          membershipId: decodeOpaqueId(row.membership_id, "WorkspaceMembershipId"),
          roles: ids(row.roles, "RoleId"),
          grants: ids(row.grants, "GrantRef"),
        };
      },
    );
  }
}

/**
 * The grants a world's owner holds by default and may delegate: `runtime:mcp-install` (0046) and
 * `runtime:world-purchase` (the owner's decision of 2026-11-26 on issue 329: purchases are the
 * developer's own commerce, and the world's owner is the developer). An actor or system identity
 * never gains them by ownership.
 */
const OWNER_DEFAULT_GRANTS = ["runtime:mcp-install", "runtime:world-purchase"] as const;

/** Reads only committed participation with exact transaction-local scope and forced RLS. */
export class PostgreSqlWorldAuthorizationReader implements WorldAuthorizationPort {
  constructor(private readonly client: PostgreSqlClient) {}
  /** Only physical command and read handlers may use a fork participant. */
  async resolvePhysicalWorld(
    principalId: PrincipalId,
    scope: RuntimeAuthorizationScope,
    access: "read" | "command" = "command",
    metadata?: RuntimeAuthorizationMetadata,
  ) {
    const current = await this.resolveWorld(principalId, scope, metadata);
    if (current !== undefined) return current;
    return read(
      this.client,
      {
        ...attribution(metadata),
        "app.tenant_id": scope.tenantId,
        "app.principal_id": principalId,
      },
      async () => {
        const row = await one(
          this.client,
          "SELECT clockgrove.physical_branch_member($1,$2,$3,$4,$5) AS facts",
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, principalId],
        );
        const facts = row?.facts as Record<string, unknown> | null | undefined;
        if (facts == null) return undefined;
        const grants = ids(facts.grants, "GrantRef").filter(
          (grant) =>
            (grant === "runtime:world-observe" || grant === "runtime:world-inspect") ===
            (access === "read"),
        );
        return {
          ...scope,
          principalId,
          membershipId: decodeOpaqueId(facts.membership, "WorldMembershipId"),
          personaId: decodeOpaqueId(facts.persona, "WorldPersonaId"),
          roles: ids(facts.roles, "RoleId"),
          grants,
          privacyCeiling: decodePrivacyCeiling({
            version: 1,
            allowedCategories: access === "read" ? facts.categories : ["public_scene"],
          }),
        };
      },
    );
  }

  async resolveWorld(
    principalId: Parameters<WorldAuthorizationPort["resolveWorld"]>[0],
    scope: RuntimeAuthorizationScope,
    metadata?: RuntimeAuthorizationMetadata,
    inspection?: "recorded-read" | "conversation",
  ) {
    return read(
      this.client,
      {
        ...attribution(metadata),
        "app.principal_id": principalId,
        "app.tenant_id": scope.tenantId,
        "app.world_id": scope.worldId,
        "app.timeline_id": scope.timelineId,
        "app.space_id": scope.spaceId,
      },
      async () => {
        const row = await one(
          this.client,
          `SELECT m.*, p.principal_id AS player_id, p.membership_id AS player_membership,
          p.persona_id AS player_persona, p.signed_in, p.banned AS player_banned
        FROM clockgrove.world_memberships m
        LEFT JOIN clockgrove.play_membership($1,$2,$3,$4,$5) p ON true
        WHERE tenant_id = $1
        AND world_id = $2 AND timeline_id = $3 AND space_id = $4 AND m.principal_id = $5
        AND (revoked_at IS NULL OR banned_at IS NOT NULL) AND committed_at <= statement_timestamp()
        AND (clockgrove.physical_membership_scope_is_addressable(banned_at IS NOT NULL OR $6::text = 'recorded-read')
          OR ($6 = 'conversation' AND clockgrove.conversation_membership_scope_is_active()))`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            principalId,
            inspection ?? null,
          ],
        );
        if (row === undefined) return undefined;
        // Voluntary departure bars re-entry too, but carries no removal notice.
        if (Array.isArray(row.roles) && row.roles.includes("player-left")) return undefined;
        const playing = !metadata?.privateEntry;
        if (
          (row.banned_at !== null && row.banned_at !== undefined) ||
          (playing && row.player_banned === true)
        )
          return {
            principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
            tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
            worldId: decodeOpaqueId(row.world_id, "WorldId"),
            timelineId: decodeOpaqueId(row.timeline_id, "TimelineId"),
            spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
            membershipId: decodeOpaqueId(row.membership_id, "WorldMembershipId"),
            banned: true as const,
          };
        if (playing && !row.player_membership) return undefined;
        return {
          principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
          ...(playing && row.signed_in === true && { guestSignedIn: true }),
          ...(playing &&
            row.player_id !== row.principal_id && {
              playerPrincipalId: decodeOpaqueId(row.player_id, "PrincipalId"),
            }),
          tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
          worldId: decodeOpaqueId(row.world_id, "WorldId"),
          timelineId: decodeOpaqueId(row.timeline_id, "TimelineId"),
          spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
          membershipId: decodeOpaqueId(
            playing ? row.player_membership : row.membership_id,
            "WorldMembershipId",
          ),
          personaId: decodeOpaqueId(
            playing ? row.player_persona : row.persona_id,
            "WorldPersonaId",
          ),
          roles: ids(row.roles, "RoleId"),
          grants: ids(
            Array.isArray(row.roles) &&
              row.roles.includes("owner") &&
              !row.roles.includes("actor") &&
              typeof row.principal_id === "string" &&
              !row.principal_id.startsWith("system:") &&
              Array.isArray(row.grants)
              ? [...new Set([...row.grants, ...OWNER_DEFAULT_GRANTS])]
              : row.grants,
            "GrantRef",
          ),
          privacyCeiling: decodePrivacyCeiling(row.privacy_ceiling),
        };
      },
    );
  }
}

/**
 * The principal's observable scopes through `clockgrove.observable_world_scopes` (0032), which
 * applies the observe grant, revocation, commitment and readiness per row. One indexed read, in
 * byte order of tenant, world, timeline and space.
 */
export class PostgreSqlWorldDirectoryReader {
  constructor(private readonly client: PostgreSqlClient) {}
  async observableScopes(principalId: PrincipalId): Promise<readonly RuntimeAuthorizationScope[]> {
    const scopes = await read(this.client, { "app.principal_id": principalId }, async () => {
      const { rows } = await this.client.query(
        `SELECT tenant_id AS "tenantId", world_id AS "worldId", timeline_id AS "timelineId",
        space_id AS "spaceId" FROM clockgrove.observable_world_scopes()
        ORDER BY tenant_id COLLATE "C", world_id COLLATE "C", timeline_id COLLATE "C", space_id COLLATE "C"`,
      );
      return rows.map(decodeBrowserScope);
    });
    if (scopes === undefined) throw new Error("malformed world directory");
    return scopes;
  }

  /** The scope's arrival readiness through `clockgrove.observable_world_readiness` (0035). */
  async readiness(
    principalId: PrincipalId,
    scope: BrowserScope,
  ): Promise<"ready" | "provisioning" | "failed" | undefined> {
    const answer = await read(
      this.client,
      { "app.principal_id": principalId, "app.tenant_id": scope.tenantId },
      async () => {
        const { rows } = await this.client.query(
          `SELECT COALESCE(clockgrove.observable_world_readiness($1,$2,$3,$4),
           CASE WHEN left($3,7) = 'branch:' AND
             (clockgrove.physical_branch_member($1,$2,$3,$4,$5)->'grants') ? 'runtime:world-observe'
             THEN 'ready' END) AS readiness`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, principalId],
        );
        const value = (rows[0] as { readiness?: unknown } | undefined)?.readiness;
        if (value === null) return null;
        if (value === "ready" || value === "provisioning" || value === "failed") return value;
        throw new Error("malformed world readiness");
      },
    );
    return answer ?? undefined;
  }
}

function attribution(metadata?: RuntimeAuthorizationMetadata): Readonly<Record<string, string>> {
  return metadata === undefined ? {} : { application_name: metadata.correlationId };
}

function ids<Name extends string>(value: unknown, name: Name) {
  if (!Array.isArray(value) || new Set(value).size !== value.length)
    throw new Error("malformed authority");
  return value.map((item) => decodeOpaqueId(item, name));
}
async function one(client: PostgreSqlClient, sql: string, values: readonly unknown[]) {
  const { rows } = await client.query(sql, values);
  if (rows.length !== 1) return undefined;
  const row = rows[0];
  if (typeof row !== "object" || row === null) return undefined;
  return row as Record<string, unknown>;
}
/**
 * A short read-only transaction with its settings installed transaction-locally, all in one
 * statement: each round trip on a direct authority connection is on the request's path.
 */
async function read<T>(
  client: PostgreSqlClient,
  settings: Readonly<Record<string, string>>,
  operation: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await withClientTransaction(client, { begin: "BEGIN READ ONLY" }, async () => {
      const entries = Object.entries(settings);
      if (entries.length > 0)
        await client.query(
          `SELECT ${entries.map((_, index) => `set_config($${2 * index + 1}, $${2 * index + 2}, true)`).join(", ")}`,
          entries.flat(),
        );
      return operation();
    });
  } catch (error) {
    // Malformed durable facts refuse; connection failures are handled at composition.
    if (
      error instanceof Error &&
      (error.name === "ContractDecodeError" || error.message === "malformed authority")
    )
      return undefined;
    throw error;
  }
}

/**
 * Guest admission, through its own `clockgrove_guest_admission` connection: that role can only
 * execute `admit_world_guest`, never read or write a table, and the Management reader cannot call it.
 */
export class PostgreSqlGuestAdmission {
  constructor(private readonly client: PostgreSqlClient) {}

  /**
   * Admits a guest to every space of a live timeline through `admit_world_guest`; 53400 is its cap,
   * 42501 a world or issuer that does not let guests in.
   */
  async admitGuest(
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
  > {
    try {
      const row = await withClientTransaction(this.client, {}, async () => {
        if (scope.privateEntry) await this.client.query("SET LOCAL app.private_guest_entry = 'on'");
        if (scope.activityOnly) await this.client.query("SET LOCAL app.guest_activity = 'on'");
        return one(
          this.client,
          `SELECT admitted_principal_id, admitted_persona_id
          FROM clockgrove_management.admit_world_guest($1, $2, $3, $4, $5)`,
          [issuer, subject, scope.tenantId, scope.worldId, scope.timelineId],
        );
      });
      if (row === undefined) throw new Error("malformed guest admission");
      return {
        principalId: decodeOpaqueId(row.admitted_principal_id, "PrincipalId"),
        personaId: decodeOpaqueId(row.admitted_persona_id, "WorldPersonaId"),
      };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "53400") return "world-full";
      if (code === "42501" && error instanceof Error && error.message === "guest-signed-in")
        return "guest-signed-in";
      if (code === "42501") return "not-shared";
      throw error;
    }
  }
}
