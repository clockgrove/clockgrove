// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Each stateless MCP exchange is authenticated and held to native read and inspector
//   authority
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeConversationSession, type RunWalk } from "@clockgrove/contracts";
import { expect } from "vitest";
import { handleWorldMcpRequest, WORLD_MCP_MAX_REQUEST_BYTES } from "../src/world-mcp-server.js";
import { nativeMcpApplication, nativeMcpCases, nativeMcpClient } from "./world-owner/mcp.js";
import { canonicalResponse, withNativeWorldOwner } from "./world-owner/native-harness.js";

const fixtureIt = nativeMcpCases("apps/runtime/test/world-mcp-server.postgres.test.ts");
fixtureIt(
  "authenticates each stateless MCP exchange and enforces native read/inspector authority",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const application = nativeMcpApplication(owner);
      let credential = "local-reader-session";
      const responses: Response[] = [];
      const {
        client,
        connect,
        value: call,
      } = nativeMcpClient(
        "fixture-client",
        async () => credential,
        async (request) => {
          const response = await handleWorldMcpRequest(application, request);
          responses.push(response.clone());
          return response;
        },
      );
      try {
        await connect();
        const tools = await client.listTools();
        expect(tools.tools.map((tool) => tool.name)).toEqual([
          "world_directory",
          "world_status",
          "entity_inspect",
          "command_receipt",
          "run_receipt",
          "run_search",
          "model_call_search",
          "world_journal",
          "event_why",
          "decision_counterfactual",
          "runtime_state",
          "runtime_action",
          "changeset_prepare",
          "changeset_apply",
          "world_copy_point",
          "world_fork",
          "world_close_copy",
          "world_start",
          "world_enter",
          "world_invite",
          "play_remove",
          "moderation_reports",
          "moderation_decide",
          "moderation_undo",
          "media_status",
          "media_collect",
          "media_appeal",
          "media_appeal_status",
          "media_send",
          "command_submit",
        ]);
        expect(tools.tools.every((tool) => tool.inputSchema.additionalProperties === false)).toBe(
          true,
        );
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
        );
        const scope = { version: 1, ...owner.scope };
        expect(await call("world_directory", { version: 1 })).toMatchObject({
          ok: true,
          value: { version: 1, entries: [{ ...owner.scope }] },
        });
        const world = `/worlds/${owner.scope.tenantId}/${owner.scope.worldId}/${owner.scope.timelineId}/${owner.scope.spaceId}`;
        expect(await call("world_status", scope)).toMatchObject({
          ok: true,
          value: { ...scope, revision: "0", privacyClass: "public_scene" },
          debugger: `${world}?debugger`,
        });
        expect(
          await call("entity_inspect", { ...scope, objectId: "fixture.keeper" }),
        ).toMatchObject({
          ok: true,
          value: { entity: { objectId: "fixture.keeper" } },
          debugger: `${world}?debugger=actors&actor=fixture.keeper`,
        });
        const commandId = await owner.sql(
          "SELECT command_id FROM clockgrove.events WHERE event_type='WorldReady'",
        );
        expect(
          await call("command_receipt", { schemaVersion: 1, ...owner.scope, commandId }),
        ).toEqual({ ok: false, status: 403, code: "authorization_refused" });
        expect(await call("model_call_search", scope)).toEqual({
          ok: false,
          status: 403,
          code: "authorization_refused",
        });
        expect(await call("world_journal", { schemaVersion: 1, ...owner.scope })).toEqual({
          ok: false,
          status: 403,
          code: "authorization_refused",
        });
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
        );
        const journal = await call("world_journal", { schemaVersion: 1, ...owner.scope });
        expect(journal).toMatchObject({ ok: true, debugger: `${world}?debugger=journal` });
        expect(journal.value.events.map((event: { type: string }) => event.type)).toContain(
          "WorldReady",
        );
        const eventId = await owner.sql(
          "SELECT event_id FROM clockgrove.events WHERE event_type='WorldReady'",
        );
        expect(await call("event_why", { ...scope, eventId })).toMatchObject({
          ok: true,
          value: { commandId },
          debugger: `${world}?debugger=journal&event=${encodeURIComponent(eventId)}`,
        });
        const receipt = await call("command_receipt", {
          schemaVersion: 1,
          ...owner.scope,
          commandId,
        });
        expect(receipt.status).toBe(200);
        expect(decodeCanonicalNode(canonicalResponse(receipt.value))).toMatchObject({
          receipt: { commandId, status: "committed" },
        });
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'`,
        );
        const session = decodeConversationSession(
          (
            await owner.request("/v1/runtime/conversations/create", {
              ...scope,
              actorId: "fixture.keeper",
            })
          ).body,
        ).sessionId;
        expect(
          (
            await owner.request("/v1/runtime/talk", {
              ...scope,
              sessionId: session,
              messageId: "mcp-server-fixture",
              text: "fixture:breaker private-mcp-server-canary",
            })
          ).status,
        ).toBe(200);
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`,
        );
        const runId = await owner.sql(
          "SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id='mcp-server-fixture'",
        );
        const run = await call("run_receipt", { ...scope, runId });
        expect(run.status).toBe(200);
        expect(run.debugger).toBe(`${world}?debugger=runs&run=${encodeURIComponent(runId)}`);
        expect(
          (run.value as RunWalk).runs.map((item) => [item.runId, item.status, item.prompt?.text]),
        ).toEqual([[runId, "completed", null]]);
        expect(JSON.stringify(run)).not.toContain("private-mcp-server-canary");
        expect(await call("run_search", scope)).toEqual({
          ok: true,
          status: 200,
          value: { runs: expect.arrayContaining([expect.objectContaining({ runId })]) },
          debugger: `${world}?debugger=runs`,
        });
        const calls = await call("model_call_search", { ...scope, runId });
        expect(calls).toMatchObject({
          ok: true,
          status: 200,
          value: {
            calls: [
              {
                runId,
                feature: "talk",
                attempts: [
                  { routeId: "native.breaker.primary", responseModel: "scripted-overload" },
                ],
              },
            ],
            nextCursor: null,
          },
          debugger: run.debugger,
        });
        expect(JSON.stringify(calls)).not.toContain("private-mcp-server-canary");
        credential = "outsider-session-token";
        expect(await call("world_directory", { version: 1 })).toEqual({
          ok: true,
          status: 200,
          value: { version: 1, entries: [] },
        });
        expect(await call("world_status", scope)).toEqual({
          ok: false,
          status: 403,
          code: "authorization_refused",
        });
        expect(await call("world_journal", { schemaVersion: 1, ...owner.scope })).toEqual({
          ok: false,
          status: 403,
          code: "authorization_refused",
        });
        credential = "local-reader-session";
        const invalid = await client.callTool({
          name: "world_status",
          arguments: { ...scope, privateCanary: "never-return-this" },
        });
        expect(JSON.stringify(invalid)).not.toContain("never-return-this");
        expect(invalid).toEqual({
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, status: 400, code: "invalid_tool_input" }),
            },
          ],
        });
        const tooLarge = await handleWorldMcpRequest(
          application,
          new Request("https://world-mcp.internal/mcp", {
            method: "POST",
            headers: { authorization: `Bearer ${credential}` },
            body: "x".repeat(WORLD_MCP_MAX_REQUEST_BYTES + 1),
          }),
        );
        expect(tooLarge.status).toBe(413);
        expect(await tooLarge.json()).toEqual({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32013, message: "request_too_large" },
        });
        expect(responses.every((response) => response.headers.get("mcp-session-id") === null)).toBe(
          true,
        );
        await owner.sql(
          "UPDATE clockgrove_management.identity_links SET revoked_at=now() WHERE subject='local-subject'",
        );
        await expect(client.listTools()).rejects.toThrow();
        expect(responses.at(-1)!.status).toBe(401);
      } finally {
        await client.close();
      }
    });
  },
  180_000,
);
