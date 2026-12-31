// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.2
// test-claim: MCP operator authority stays canonical and changesets stay unavailable
import { decodeCanonicalNode } from "@clockgrove/application";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect } from "vitest";
import type { RuntimeStateView } from "../src/inspector.js";
import { WORLD_MCP_READ_TOOLS } from "../src/world-mcp-reads.js";
import { handleWorldMcpRequest } from "../src/world-mcp-server.js";
import { advanceCommand } from "./world-fixture.js";
import { nativeMcpApplication, nativeMcpCases, nativeMcpClient } from "./world-owner/mcp.js";
import {
  canonicalResponse,
  type NativeWorldOwner,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const fixtureIt = nativeMcpCases(
  "apps/runtime/test/world-mcp-operations.postgres.test.ts",
  "fixture",
  { queues: true },
);
fixtureIt(
  "keeps MCP operator authority canonical and changesets unavailable",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      let credential = "local-reader-session";
      const application = nativeMcpApplication(owner);
      const { client, connect, call } = nativeMcpClient(
        "fixture-operator",
        async () => credential,
        (request) => handleWorldMcpRequest(application, request),
      );
      const scope = { schemaVersion: 1, ...owner.scope };
      const action = {
        ...scope,
        action: "repair-publication",
        messageId: "mcp-repair:dispatch:world-reactions",
      };
      const refused = {
        error: true,
        value: { ok: false, status: 403, code: "authorization_refused" },
      };
      try {
        await connect();
        const catalog = (await client.listTools()).tools;
        expect(
          catalog.find((tool) => tool.name === "play_remove")?.annotations?.destructiveHint,
        ).toBe(true);
        expect(
          catalog
            .slice(WORLD_MCP_READ_TOOLS.length)
            .map(({ name, annotations }) => [name, annotations?.readOnlyHint]),
        ).toEqual([
          ["runtime_state", true],
          ["runtime_action", false],
          ["changeset_prepare", true],
          ["changeset_apply", true],
          ["world_copy_point", true],
          ["world_fork", false],
          ["world_close_copy", false],
          ["world_start", false],
          ["world_enter", false],
          ["world_invite", false],
          ["play_remove", false],
          ["moderation_reports", true],
          ["moderation_decide", false],
          ["moderation_undo", false],
          ["media_status", true],
          ["media_collect", false],
          ["media_appeal", false],
          ["media_appeal_status", true],
          ["media_send", false],
          ["command_submit", false],
        ]);
        expect(
          catalog.find(({ name }) => name === "decision_counterfactual")?.annotations?.readOnlyHint,
        ).toBe(false);
        expect(catalog.every(({ inputSchema }) => inputSchema.additionalProperties === false)).toBe(
          true,
        );
        expect(await call("runtime_state", scope)).toEqual(refused);
        expect(await call("runtime_action", action)).toEqual(refused);
        expect(await call("runtime_action", { ...action, action: "replay-message" })).toEqual(
          refused,
        );
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
        );
        const view = await call("runtime_state", scope);
        expect(view.error).toBe(false);
        expect(
          (decodeCanonicalNode(canonicalResponse(view.value.value)) as RuntimeStateView).authority,
        ).toBe("journal");
        expect(await call("runtime_action", action)).toEqual(refused);
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-operate')",
        );
        // Force an actual Queue publication failure, then recover it through the MCP action.
        await owner.sql(
          `CREATE FUNCTION clockgrove.mcp_oversize() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.dispatch_id='${action.messageId}' THEN NEW.payload := NEW.payload || jsonb_build_object('pad', repeat('x', 130000)); END IF; RETURN NEW; END $$; CREATE TRIGGER mcp_oversize BEFORE INSERT ON clockgrove.event_dispatches FOR EACH ROW EXECUTE FUNCTION clockgrove.mcp_oversize()`,
        );
        const advance = await owner.submit(
          advanceCommand(owner.world, "mcp-repair", 120_000n, null),
        );
        expect(advance.status, JSON.stringify(advance.body)).toBe(200);
        // The post-commit hint uses waitUntil; the command response does not settle attempt one.
        // A message the Queue can never accept (too big) fails at once, with no retries.
        await waitForOwnerSql(
          owner.sql,
          `SELECT status || '|' || attempts || '|' || last_error_class FROM clockgrove.event_dispatches WHERE dispatch_id='${action.messageId}'`,
          "failed|1|permanent",
          120_000,
        );
        await owner.sql(
          "DROP TRIGGER mcp_oversize ON clockgrove.event_dispatches; DROP FUNCTION clockgrove.mcp_oversize(); UPDATE clockgrove.event_dispatches SET payload=payload-'pad'",
        );
        expect(await call("runtime_action", action)).toEqual({
          error: false,
          value: {
            ok: true,
            status: 200,
            value: {
              action: "repair-publication",
              messageId: action.messageId,
              outcome: "repaired",
            },
          },
        });
        expect(
          await owner.sql(
            `SELECT status || '|' || attempts FROM clockgrove.event_dispatches WHERE dispatch_id='${action.messageId}'`,
          ),
        ).toBe("pending|1");
        expect(
          await owner.sql(
            "SELECT principal_id || '|' || action || '|' || decision || '|' || reason_code FROM clockgrove.runtime_operator_actions WHERE reason_code='repaired'",
          ),
        ).toBe("principal-runtime|repair-publication|allow|repaired");
        credential = "outsider-session-token";
        expect(await call("runtime_state", scope)).toEqual(refused);
        expect(await call("runtime_action", action)).toEqual(refused);
        credential = "local-reader-session";
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-operate')",
        );
        expect(await call("runtime_action", action)).toEqual(refused);
        for (const name of ["changeset_prepare", "changeset_apply"]) {
          const before = application.paths.length;
          expect(await call(name, scope)).toEqual({
            error: true,
            value: { ok: false, status: 409, code: "changesets_unavailable_until_wave_7" },
          });
          expect(application.paths.slice(before)).toEqual(["/v1/runtime/world-directory"]);
          expect(await call(name, { ...scope, payload: "private-canary" })).toEqual({
            error: true,
            value: { ok: false, status: 400, code: "invalid_tool_input" },
          });
        }
        expect(
          await call("runtime_action", { ...action, messageId: "x".repeat(65 * 1024) }),
        ).toEqual({ error: true, value: { ok: false, status: 400, code: "invalid_tool_input" } });
        expect(await call("runtime_action", { ...action, action: "grant-access" })).toEqual({
          error: true,
          value: { ok: false, status: 400, code: "invalid_tool_input" },
        });
        await checkInterventions(owner, action.messageId);
        await owner.sql(
          "UPDATE clockgrove_management.identity_links SET revoked_at=now() WHERE subject='local-subject'",
        );
        await expect(
          client.callTool({ name: "changeset_apply", arguments: scope }),
        ).rejects.toThrow();
      } finally {
        await client.close();
      }
    });
  },
  180_000,
);

async function checkInterventions(owner: NativeWorldOwner, repairedId: string) {
  const messageId = `${"x".repeat(1000)}:dispatch:world-reactions`;
  const events = new EventsClientExtension();
  const client = new Client(
    { name: "intervention-reader", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://runtime.example.test/mcp"), {
        authProvider: { token: () => owner.token("local-reader-session") },
        fetch: (url, init) => owner.fetchStream(new Request(url, init)),
      }),
    );
    const name = "runtime.intervention";
    expect((await events.list()).events).toContainEqual(
      expect.objectContaining({ name, delivery: expect.arrayContaining(["push"]) }),
    );
    const gaps: (string | null)[] = [];
    const subscribe = (cursor: string | null) =>
      events.subscribe({
        name,
        arguments: { ...owner.scope },
        delivery: "push",
        cursor,
        onGap: (position) => gaps.push(position),
      });
    const resume = async (cursor: string | null, action?: string) => {
      const subscription = await subscribe(cursor);
      let eventId: string | undefined;
      try {
        if (action) {
          const event = await subscription[Symbol.asyncIterator]().next();
          expect(event.done).toBe(false);
          eventId = event.value.eventId;
          expect(event.value.data).toEqual({ ...owner.scope, messageId, action });
        }
        expect(subscription.cursor).not.toBeNull();
        expect(gaps).toEqual([]);
        return { cursor: subscription.cursor, eventId };
      } finally {
        await subscription.cancel();
      }
    };

    const { cursor: pending } = await resume(null);
    await owner.sql(`UPDATE clockgrove.event_dispatches SET dispatch_id='${messageId}', next_attempt_at=now()-interval '6 minutes'
      WHERE dispatch_id='${repairedId}';
      UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["operator_evidence"]}'`);
    expect((await resume(pending)).cursor).toEqual(pending);
    await owner.sql(`UPDATE clockgrove.world_memberships SET
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`);
    const overdue = await resume(pending, "reconcile-publication");
    expect(await resume(pending, "reconcile-publication")).toEqual(overdue);
    await owner.sql(`UPDATE clockgrove.event_dispatches SET next_attempt_at=now()+interval '1 minute'
      WHERE dispatch_id='${messageId}'`);
    const retry = await resume(overdue.cursor);
    expect(retry.cursor).toEqual(pending);
    await owner.sql(`UPDATE clockgrove.event_dispatches SET next_attempt_at=now()-interval '8 minutes'
      WHERE dispatch_id='${messageId}'`);
    const again = await resume(retry.cursor, "reconcile-publication");
    expect(again.eventId).not.toEqual(overdue.eventId);
    await owner.sql(`UPDATE clockgrove.event_dispatches SET status='delivered', settled_at=now(),
      dead_lettered_at=now(), dead_letter_class='internal' WHERE dispatch_id='${messageId}'`);
    const deadLettered = await resume(again.cursor, "replay-message");
    await owner.sql(`UPDATE clockgrove.event_dispatches SET status='failed', attempts=attempts+1,
      last_error_class='permanent', dead_lettered_at=NULL, dead_letter_class=NULL
      WHERE dispatch_id='${messageId}'`);
    const failed = await resume(deadLettered.cursor, "repair-publication");
    await owner.sql(`UPDATE clockgrove.world_memberships SET
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}'`);
    await expect(subscribe(null)).rejects.toMatchObject({ kind: "forbidden" });
    await owner.sql(`UPDATE clockgrove.world_memberships SET
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}',
      grants=array_remove(grants,'runtime:world-inspect')`);
    await expect(subscribe(failed.cursor)).rejects.toMatchObject({ kind: "forbidden" });
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
    );
  } finally {
    await client.close();
  }
}
