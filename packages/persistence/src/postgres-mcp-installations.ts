import {
  type McpCredentialGovernance,
  type McpInstallationAuthority,
  type McpInstallationChange,
  type McpInstallationScope,
  mcpInstallationRequest,
  PreviewCredentialDenied,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { decodeResult, encodeRequest } from "./postgres-journal.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** Canonical governance; authenticated routes and production adapter ownership compose separately. */
export class PostgreSqlMcpInstallations implements McpCredentialGovernance {
  constructor(private readonly client: PostgreSqlClient) {}
  authorize(
    authorization: RuntimeAuthorizationContext,
    scope: McpInstallationScope,
  ): Promise<boolean> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.mcp_install_authority($1,$2,$3,$4,$5) AS authority",
        [authorization.tenantId, scope.worldId, scope.timelineId, scope.spaceId, scope.partitionId],
      );
      return (result.rows[0] as { authority: McpInstallationAuthority | null }).authority !== null;
    });
  }
  async authorizeCredential(
    authorization: RuntimeAuthorizationContext,
    scope: McpInstallationScope,
  ): Promise<boolean> {
    const outcome = await withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT tl.kind FROM clockgrove.timelines tl
         WHERE tl.tenant_id=$1 AND tl.world_id=$2 AND tl.timeline_id=$3
           AND clockgrove.mcp_install_authority($1,$2,$3,$4,$5) IS NOT NULL`,
        [authorization.tenantId, scope.worldId, scope.timelineId, scope.spaceId, scope.partitionId],
      );
      const timeline = result.rows[0] as { kind: string } | undefined;
      if (!timeline) return "unauthorized";
      if (timeline.kind === "live") return "live";
      await this.client.query(
        "SELECT clockgrove.record_inspector_access($1,$2,$3,NULL,'deny','preview_credential_denied','installation-credential',NULL)",
        [scope.worldId, scope.timelineId, scope.spaceId],
      );
      return "preview";
    });
    // The denial is returned after its audit has committed.
    if (outcome === "preview") throw new PreviewCredentialDenied();
    return outcome === "live";
  }
  change(
    authorization: RuntimeAuthorizationContext,
    scope: McpInstallationScope,
    change: McpInstallationChange,
    commandId: string,
    issuedAt: string,
  ) {
    return withClientTransaction(this.client, { authorization }, async () => {
      const canonical = await this.client.query(
        "SELECT clockgrove.mcp_install_authority($1,$2,$3,$4,$5) AS authority",
        [authorization.tenantId, scope.worldId, scope.timelineId, scope.spaceId, scope.partitionId],
      );
      const authority = (canonical.rows[0] as { authority: McpInstallationAuthority | null })
        .authority;
      if (authority === null) throw new Error("MCP installation authority required");
      const request = mcpInstallationRequest(
        authorization,
        scope,
        change,
        commandId,
        issuedAt,
        authority,
      );
      const result = await this.client.query(
        "SELECT clockgrove.change_mcp_installation($1::bytea,$2::jsonb) AS result",
        [request.commandBytes, encodeRequest(request)],
      );
      return decodeResult(result.rows[0]);
    });
  }
  read(
    authorization: RuntimeAuthorizationContext,
    scope: Pick<McpInstallationScope, "worldId" | "timelineId">,
    installationId: string,
  ) {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT installation_id,space_id,owner_principal_id,url,status,snapshot,reviews,drifted,revision::text AS revision FROM clockgrove.mcp_installations WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND installation_id=$4",
        [authorization.tenantId, scope.worldId, scope.timelineId, installationId],
      );
      return result.rows[0] as Record<string, unknown> | undefined;
    });
  }
}
