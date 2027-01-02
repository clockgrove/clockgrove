// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6.3
// test-claim: Model failures and cumulative spend crossings push only scoped identifiers under
//   current inspector authority
import { decodeConversationSession } from "@clockgrove/contracts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect } from "vitest";
import { nativeMcpCases } from "./world-owner/mcp.js";
import { withNativeWorldOwner } from "./world-owner/native-harness.js";

const fixtureIt = nativeMcpCases("apps/runtime/test/world-mcp-model-events.postgres.test.ts");

fixtureIt(
  "delivers failed attempts by push and poll and pushes a spend crossing only with current inspector authority",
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
        const budget = { capMicrousd: 52, fraction: 0.5 };
        const subscribe = (
          name: (typeof names)[number],
          cursor: string | null = null,
          threshold = budget,
          delivery: "poll" | "push" = "push",
        ) =>
          events.subscribe({
            name,
            arguments:
              name === "spend.crossed" ? { ...owner.scope, ...threshold } : { ...owner.scope },
            delivery,
            cursor,
            onGap: (position) => gaps.push(position),
          });
        const poll = (cursor: string | null = null) =>
          subscribe("model.failed", cursor, budget, "poll");
        await expect(poll()).rejects.toMatchObject({ kind: "forbidden" });
        for (const name of names) {
          expect(listed).toContainEqual(
            expect.objectContaining({ name, delivery: expect.arrayContaining(["push", "poll"]) }),
          );
          await expect(subscribe(name)).rejects.toMatchObject({ kind: "forbidden" });
        }
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
        );
        const start = async (name: (typeof names)[number], threshold = budget) => {
          const subscription = await subscribe(name, null, threshold);
          const cursor = subscription.cursor;
          await subscription.cancel();
          expect(cursor).not.toBeNull();
          return cursor;
        };
        const initial = await poll();
        const pollCursor = initial.cursor;
        await initial.cancel();
        expect(pollCursor).not.toBeNull();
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
          threshold = budget,
        ) => {
          const subscription = await subscribe(name, cursor, threshold);
          try {
            const stream = subscription[Symbol.asyncIterator]();
            const ids = new Set<string>();
            for (const data of expected) {
              const event = await stream.next();
              expect(event.done).toBe(false);
              expect(event.value.data).toEqual(data);
              ids.add(event.value.eventId);
            }
            expect(ids.size).toBe(expected.length);
            expect(gaps).toEqual([]);
          } finally {
            await subscription.cancel();
          }
        };
        await replay("model.failed", failures, [first, second, terminal]);
        await replay("spend.crossed", spend, [second]);

        const exact = { capMicrousd: 100, fraction: 0.55 };
        const laterFailures = await start("model.failed");
        const laterSpend = await start("spend.crossed", exact);
        // These invocations become visible after the checkpoint despite older recording times.
        const background = async (digit: string, cost: number) => {
          const traceId = digit.repeat(32);
          await owner.sql(`INSERT INTO clockgrove.feature_model_calls
            (tenant_id, world_id, timeline_id, space_id, call_id, trace_id, recorded_at, evidence)
            SELECT tenant_id, world_id, '${scope.timelineId}', '${scope.spaceId}', 'repeated',
              '${traceId}', '2020-01-01T00:00:00Z',
              evidence || jsonb_build_object('feature','consolidation','costMicrousd',${cost})
            FROM clockgrove.model_calls WHERE call_id='${first.callId}'`);
          return { ...owner.scope, callId: "repeated", traceId, runId: null, commandId: null };
        };
        const active = await poll(pollCursor);
        expect(active.deliveryMode).toBe("poll");
        const polled = active[Symbol.asyncIterator]();
        for (const data of [first, second, terminal]) {
          const event = await polled.next();
          expect(event.done).toBe(false);
          expect(event.value.data).toEqual(data);
        }
        const before = await background("1", 54);
        const crossing = await background("2", 1);
        const after = await background("3", 1);
        await replay("model.failed", laterFailures, [before, crossing, after]);
        await replay("spend.crossed", laterSpend, [crossing], exact);
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-inspect')",
        );
        // The next automatic poll has three pending failures, but the grant is gone.
        await expect(polled.next()).rejects.toMatchObject({ kind: "forbidden" });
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
