// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.6
// test-claim: An authorized installation owner opens its live provider and records a fixed preview
//   refusal before opening any provider
import { createHash } from "node:crypto";
import {
  McpCredentialError,
  McpCredentialInstallation,
  McpCredentialVault,
  type McpSealedCredential,
  PreviewCredentialDenied,
  type ToolExecutionPort,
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

for (const attack of [
  "reference guessing",
  "provider-ID substitution",
  "nested tool calls",
  "redirects",
] as const) {
  it.skipIf(!isNativeWorldOwnerChild())(
    `audits preview ${attack} before provider I/O`,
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
        privacy_ceiling='${JSON.stringify(privacyCeiling)}' WHERE timeline_id='${live}' AND principal_id='${principalId}'`);
        const { branchTimelineId: branch, manifest } = await forkAsFixtureMember(
          owner,
          `attack-${attack.replaceAll(" ", "-")}`,
        );
        await owner.sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,'${branch}',space_id,principal_id,'attack-member',persona_id,roles,
        ARRAY['runtime:mcp-install'],privacy_ceiling,statement_timestamp() FROM clockgrove.world_memberships
        WHERE timeline_id='${live}' AND space_id='${spaceId}' AND principal_id='${principalId}'`);
        const { partitionId } = manifest.partitionHeads[0]!;
        const streamId =
          await owner.sql(`SELECT stream_id FROM clockgrove.streams WHERE timeline_id='${live}'
        AND partition_id='${partitionId}' ORDER BY stream_id LIMIT 1`);
        const requests: string[] = [];
        const opened: string[] = [];
        const key = await crypto.subtle.importKey(
          "raw",
          new Uint8Array(32).fill(7),
          "AES-GCM",
          false,
          ["encrypt", "decrypt"],
        );
        let redirect = false;
        const network = {
          resolve: async () => ["93.184.216.34"],
          request: async (target: string, init: RequestInit) => {
            requests.push(target);
            if (redirect)
              return new Response(null, {
                status: 307,
                headers: { Location: "https://live.example/mcp" },
              });
            const rpc = JSON.parse(String(init.body)) as { id: number; method: string };
            if (rpc.method === "notifications/initialized")
              return new Response(null, { status: 202 });
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result:
                rpc.method === "initialize"
                  ? {
                      protocolVersion: "2025-11-25",
                      serverInfo: { name: "fixture", version: "1" },
                      capabilities: { tools: {} },
                    }
                  : { tools: [{ name: "lookup", inputSchema: { type: "object" } }] },
            });
          },
        };
        const liveId = "live-installation";
        const installationId =
          attack === "reference guessing"
            ? "guessed-installation-reference"
            : attack === "redirects"
              ? "redirect-installation"
              : attack === "provider-ID substitution"
                ? "other-installation"
                : liveId;
        const commandId = `attack-${attack}`;
        await withClient(owner.fixture.environment, async (client) => {
          const governance = new PostgreSqlMcpInstallations(client);
          const open = (timelineId: string, id: string, url = "https://live.example/mcp") =>
            McpCredentialInstallation.open(
              governance,
              network,
              authorization,
              { worldId, timelineId, spaceId, partitionId, streamId },
              { installationId: id, url, commandId },
              async (scope) => {
                opened.push(`${scope.timelineId}:${scope.installationId}`);
                const sealed = new Map<string, McpSealedCredential>();
                return {
                  vault: new McpCredentialVault(
                    {
                      read: async (reference) => sealed.get(reference),
                      fence: async (reference) => sealed.get(reference),
                      compareAndSwap: async (reference, revision, value) => {
                        if ((sealed.get(reference)?.revision ?? null) !== revision) return false;
                        sealed.set(reference, value);
                        return true;
                      },
                    },
                    "fixture",
                    new Map([["fixture", key]]),
                  ),
                  close: async () => undefined,
                };
              },
            );
          const liveHandle = await open(live, liveId);
          await liveHandle.connectStatic(
            "fixture-only-token",
            "install-live-credential",
            "2026-01-01T00:00:00Z",
          );
          expect(requests.length).toBe(3);
          if (attack === "provider-ID substitution") {
            const other = await open(live, installationId, "https://other.example/mcp");
            await other.connectStatic(
              "other-fixture-token",
              "install-other",
              "2026-01-01T00:00:00Z",
            );
            await other.close();
          }
          requests.length = 0;
          redirect = attack === "redirects";
          const url = redirect ? "https://redirect.example/mcp" : "https://live.example/mcp";
          const calls: string[] = [];
          // Local fixture tool nesting exercises the actual credential owner in the inner call.
          const tools = (timelineId: string): ToolExecutionPort => ({
            execute: async (request) => {
              calls.push(request.toolId);
              if (request.toolId === "outer")
                return tools(timelineId).execute({ ...request, toolId: "inner" });
              const handle = await open(timelineId, String(request.input), url);
              await handle.close();
              return [];
            },
          });
          const attempt =
            attack === "nested tool calls"
              ? tools(branch).execute({ runId: commandId, toolId: "outer", input: installationId })
              : open(branch, installationId, url);
          await expect(attempt).rejects.toBeInstanceOf(PreviewCredentialDenied);
          await expect(attempt).rejects.toMatchObject({ code: "preview_credential_denied" });
          expect(calls).toEqual(attack === "nested tool calls" ? ["outer", "inner"] : []);
          expect(opened.filter((scope) => scope.startsWith(`${branch}:`))).toEqual([]);
          expect(requests).toEqual([]);
          const digest = (value: string) => createHash("sha256").update(value).digest("hex");
          expect(
            await owner.sql(`SELECT tenant_id||'|'||world_id||'|'||timeline_id||'|'||space_id||'|'||principal_id||'|'||decision||'|'||encode(installation_digest,'hex')||'|'||encode(operation_digest,'hex')
              FROM clockgrove.preview_installation_denials`),
          ).toBe(
            `${tenantId}|${worldId}|${branch}|${spaceId}|${principalId}|preview_credential_denied|${digest(installationId)}|${digest(commandId)}`,
          );
          expect(
            await owner.sql(`SELECT timeline_id||'|'||principal_id||'|'||subject||'|'||decision||'|'||reason_code
          FROM clockgrove.inspector_accesses WHERE subject='installation-credential'`),
          ).toBe(`${branch}|${principalId}|installation-credential|deny|preview_credential_denied`);
          if (attack === "nested tool calls") {
            calls.length = 0;
            await expect(
              tools(live).execute({ runId: commandId, toolId: "outer", input: installationId }),
            ).rejects.toMatchObject({ code: "installation_unavailable" });
            expect(calls).toEqual(["outer", "inner"]);
            expect(requests).toEqual([]);
          } else if (attack === "provider-ID substitution") {
            await expect(open(live, installationId, url)).rejects.toMatchObject({
              code: "installation_unavailable",
            });
            expect(requests).toEqual([]);
          } else {
            const counterpart = await open(live, installationId, url);
            const connected = counterpart.connectStatic(
              "fixture-only-token",
              "live-counterpart",
              "2026-01-01T00:00:00Z",
            );
            if (redirect)
              await expect(connected).rejects.toMatchObject({ code: "unsafe_redirect" });
            else await connected;
            expect(requests.length).toBe(redirect ? 1 : 3);
            await counterpart.close();
          }
          await liveHandle.close();
        });
      });
    },
    210_000,
  );
}
