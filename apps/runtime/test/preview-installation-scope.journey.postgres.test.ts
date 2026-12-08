import { createHash } from "node:crypto";
import {
  McpCredentialError,
  McpCredentialInstallation,
  McpCredentialVault,
  PreviewCredentialDenied,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlMcpInstallations, withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { withClient } from "./world-fixture.js";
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
      let io = 0;
      const unused = async () => {
        io++;
        throw new Error("fixture unexpectedly performed I/O");
      };
      let opened = 0;
      let closed = 0;
      await withClient(owner.fixture.environment, async (client) => {
        const governance = new PostgreSqlMcpInstallations(client);
        const installationId = "declared-fixture";
        const commandId = "declared-installation-open";
        const open = (timelineId: string) =>
          McpCredentialInstallation.open(
            governance,
            { resolve: unused, request: unused },
            authorization,
            { worldId, timelineId, spaceId, partitionId, streamId },
            { installationId, url: "https://example.invalid/fixture", commandId },
            async () => {
              opened++;
              return {
                vault: new McpCredentialVault(
                  { read: unused, fence: unused, compareAndSwap: unused },
                  "fixture",
                  new Map(),
                ),
                close: async () => {
                  closed++;
                },
              };
            },
          );
        const branchOpen = open(branch);
        await expect(branchOpen).rejects.toBeInstanceOf(PreviewCredentialDenied);
        await expect(branchOpen).rejects.toMatchObject({ code: PreviewCredentialDenied.code });
        await expect(open(branch)).rejects.toBeInstanceOf(PreviewCredentialDenied);
        expect(opened).toBe(0);
        const liveHandle = await open(live);
        expect(opened).toBe(1);
        await owner.sql(`UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
          WHERE tenant_id='${tenantId}' AND world_id='${worldId}' AND timeline_id='${live}'
            AND space_id='${spaceId}' AND principal_id='${principalId}'`);
        await expect(
          liveHandle.revoke("installation-owner-cleanup", "2026-01-01T00:00:00Z"),
        ).rejects.toBeInstanceOf(McpCredentialError);
        expect(closed).toBe(1);
        expect(io).toBe(0);

        const readReceipts = () =>
          withClientTransaction(
            client,
            { authorization },
            async () =>
              (
                await client.query(
                  `SELECT receipt_id, tenant_id, world_id, timeline_id, space_id, principal_id, decision,
                      encode(installation_digest,'hex') AS installation, encode(operation_digest,'hex') AS operation
                 FROM clockgrove.preview_installation_denials ORDER BY decided_at, receipt_id`,
                )
              ).rows as { receipt_id: string }[],
          );
        const receipts = await readReceipts();
        const digest = (id: string) => createHash("sha256").update(id).digest("hex");
        const expected = {
          tenant_id: tenantId,
          world_id: worldId,
          timeline_id: branch,
          space_id: spaceId,
          principal_id: principalId,
          decision: PreviewCredentialDenied.code,
          installation: digest(installationId),
          operation: digest(commandId),
        };
        expect(receipts).toMatchObject([expected, expected]);
        expect(new Set(receipts.map((r) => r.receipt_id)).size).toBe(2);
        expect(await readReceipts()).toEqual(receipts);
        // Age just this known receipt in the disposable fixture, then exercise normal maintenance.
        const oldest = receipts[0]!.receipt_id;
        await owner.withSqlClient((admin) =>
          admin.query(
            "UPDATE clockgrove.preview_installation_denials SET decided_at=statement_timestamp()-interval '91 days' WHERE receipt_id=$1",
            [oldest],
          ),
        );
        expect(await readReceipts()).toEqual(receipts.slice(1));
        await client.query("SELECT clockgrove.expire_preview_installation_denials()");
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.preview_installation_denials"),
        ).toBe("1");
      });
      expect(
        await owner.sql(`SELECT timeline_id||'|'||decision||'|'||reason_code
      FROM clockgrove.inspector_accesses WHERE tenant_id='${tenantId}' AND world_id='${worldId}'
        AND principal_id='${principalId}' AND subject='installation-credential'`),
      ).toBe(
        [
          `${branch}|deny|preview_credential_denied`,
          `${branch}|deny|preview_credential_denied`,
        ].join("\n"),
      );
    });
  },
  210_000,
);
