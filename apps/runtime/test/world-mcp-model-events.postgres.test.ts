import { decodeConversationSession } from "@clockgrove/contracts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect } from "vitest";
import { nativeMcpCases } from "./world-owner/mcp.js";
import { withNativeWorldOwner } from "./world-owner/native-harness.js";

const fixtureIt = nativeMcpCases("apps/runtime/test/world-mcp-model-events.postgres.test.ts");

fixtureIt(
  "pushes failed attempts and a cumulative spend crossing only with current inspector authority",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const scope = { version: 1, ...owner.scope };
      await owner.sql(`UPDATE clockgrove.world_memberships SET
      grants=array_append(grants,'runtime:world-observe'),
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'`);
      const events = new EventsClientExtension();
      const client = new Client(
        { name: "model-reader", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
      );
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL("https://runtime.example.test/mcp"), {
            authProvider: { token: () => owner.token("local-reader-session") },
            fetch: (url, init) => owner.fetchStream(new Request(url, init)),
          }),
        );
        const names = ["model.failed", "spend.crossed"] as const;
        const listed = (await events.list()).events;
        const gaps: (string | null)[] = [];
        const subscribe = (name: (typeof names)[number], cursor: string | null = null) =>
          events.subscribe({
            name,
            arguments:
              name === "spend.crossed"
                ? { ...owner.scope, capMicrousd: 52, fraction: 0.5 }
                : { ...owner.scope },
            delivery: "push",
            cursor,
            onGap: (position) => gaps.push(position),
          });
        for (const name of names) {
          expect(listed).toContainEqual(
            expect.objectContaining({ name, delivery: expect.arrayContaining(["push"]) }),
          );
          await expect(subscribe(name)).rejects.toMatchObject({ kind: "forbidden" });
        }
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
        );
        const start = async (name: (typeof names)[number]) => {
          const subscription = await subscribe(name);
          const cursor = subscription.cursor;
          await subscription.cancel();
          expect(cursor).not.toBeNull();
          return cursor;
        };
        const failures = await start("model.failed");
        const spend = await start("spend.crossed");
        const { sessionId } = decodeConversationSession(
          (
            await owner.request("/v1/runtime/conversations/create", {
              ...scope,
              actorId: "fixture.keeper",
            })
          ).body,
        );
        const talk = async (messageId: string, text: string) => {
          expect(
            (await owner.request("/v1/runtime/talk", { ...scope, sessionId, messageId, text }))
              .status,
          ).toBe(200);
          const row =
            await owner.sql(`SELECT json_build_object('callId', c.call_id, 'traceId', c.trace_id,
          'runId', c.run_id, 'commandId', c.command_id)
          FROM clockgrove.model_calls c JOIN clockgrove.agent_runs r USING(tenant_id,run_id)
          WHERE r.input_message_id='${messageId}'`);
          return { ...owner.scope, ...JSON.parse(row) };
        };
        const first = await talk("first", "fixture:breaker fallback");
        const second = await talk("second", "fixture:breaker fallback");
        const terminal = await talk("terminal", "fixture:breaker overload");
        const replay = async (
          name: (typeof names)[number],
          cursor: string | null,
          expected: unknown[],
        ) => {
          const subscription = await subscribe(name, cursor);
          try {
            const stream = subscription[Symbol.asyncIterator]();
            for (const data of expected) {
              const event = await stream.next();
              expect(event.done).toBe(false);
              expect(event.value.data).toEqual(data);
            }
            expect(gaps).toEqual([]);
          } finally {
            await subscription.cancel();
          }
        };
        await replay("model.failed", failures, [first, second, terminal]);
        await replay("spend.crossed", spend, [second]);
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-inspect')",
        );
        await expect(subscribe("model.failed", failures)).rejects.toMatchObject({
          kind: "forbidden",
        });
        await expect(subscribe("spend.crossed", spend)).rejects.toMatchObject({
          kind: "forbidden",
        });
      } finally {
        await client.close();
      }
    });
  },
  180_000,
);
