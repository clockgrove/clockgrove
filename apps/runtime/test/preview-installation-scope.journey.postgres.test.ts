import {
  McpCredentialInstallation,
  McpCredentialVault,
  PreviewCredentialDenied,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlMcpInstallations } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-installation-scope.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs the declared installation-owner fixture",
  () => runNativeWorldOwnerProcess(file, "fixture/reference"),
  210_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "audits a preview installation denial before its inert provider opens",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const { tenantId, worldId, timelineId: live, spaceId } = owner.scope;
      const principalId = decodeOpaqueId("principal-runtime", "PrincipalId");
      const privacyCeiling = {
        version: 1,
        allowedCategories: ["public_scene", "operator_evidence", "private_cognition"],
      } as const;
      const authorization = {
        tenantId: decodeOpaqueId(tenantId, "TenantId"),
        principalId,
        privacyCeiling,
      };
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author','runtime:mcp-install'],
      privacy_ceiling='${JSON.stringify(privacyCeiling)}' WHERE tenant_id='${tenantId}' AND world_id='${worldId}'
        AND timeline_id='${live}' AND space_id='${spaceId}' AND principal_id='${principalId}'`);
      const { branchTimelineId: branch, manifest } = await forkAsFixtureMember(
        owner,
        "installation-owner",
      );
      await owner.sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,'${branch}',space_id,principal_id,'preview-install-owner',persona_id,roles,
             ARRAY['runtime:mcp-install'],privacy_ceiling,statement_timestamp() FROM clockgrove.world_memberships
      WHERE tenant_id='${tenantId}' AND world_id='${worldId}' AND timeline_id='${live}' AND space_id='${spaceId}' AND principal_id='${principalId}'`);
      const { partitionId } = manifest.partitionHeads[0]!;
      const streamId =
        await owner.sql(`SELECT stream_id FROM clockgrove.streams WHERE tenant_id='${tenantId}'
      AND world_id='${worldId}' AND timeline_id='${live}' AND partition_id='${partitionId}' ORDER BY stream_id LIMIT 1`);
      const unused = async () => {
        throw new Error("fixture unexpectedly performed I/O");
      };
      let opened = 0;
      await owner.withSqlClient(async (client) => {
        const governance = new PostgreSqlMcpInstallations(client);
        const open = (timelineId: string) =>
          McpCredentialInstallation.open(
            governance,
            { resolve: unused, request: unused },
            authorization,
            { worldId, timelineId, spaceId, partitionId, streamId },
            { installationId: "declared-fixture", url: "https://example.invalid/fixture" },
            async () => {
              opened++;
              return {
                vault: new McpCredentialVault(
                  { read: unused, fence: unused, compareAndSwap: unused },
                  "fixture",
                  new Map(),
                ),
                close: async () => {},
              };
            },
          );
        const branchOpen = open(branch);
        await expect(branchOpen).rejects.toBeInstanceOf(PreviewCredentialDenied);
        await expect(branchOpen).rejects.toMatchObject({ code: PreviewCredentialDenied.code });
        expect(opened).toBe(0);
        const liveHandle = await open(live);
        expect(opened).toBe(1);
        await liveHandle.close();
      });
      expect(
        await owner.sql(`SELECT timeline_id||'|'||decision||'|'||reason_code
      FROM clockgrove.inspector_accesses WHERE tenant_id='${tenantId}' AND world_id='${worldId}'
        AND principal_id='${principalId}' AND subject='installation-credential'`),
      ).toBe(`${branch}|deny|preview_credential_denied`);
    });
  },
  210_000,
);
