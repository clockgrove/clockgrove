// test-tier: 1
// test-seconds: 6.3
// test-claim: Trusted-issuer tokens reach the public MCP application APIs only within current
//   isolation
// test-reason: Measured 9.8 s locally, over or within reach of tier 0's 15 s on CI's slower
//   runners, so it runs after each merge to main.

import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { decodeConversationSession, type RunWalk } from "@clockgrove/contracts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EVENTS_POLL_METHOD, EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import { createTestIssuer, TEST_ISSUER } from "../local/test-issuer.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/world-mcp-public.postgres.test.ts";
const ORIGIN = "https://runtime.example.test";
it.skipIf(isNativeWorldOwnerChild())(
  "owns the authenticated public MCP native isolation attack proof",
  async () => runNativeWorldOwnerProcess(FILE, "fixture/reference"),
  240_000,
);
it.skipIf(!isNativeWorldOwnerChild()).concurrent(
  "connects trusted-issuer tokens to native application APIs with current isolation",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const member = await owner.token("local-reader-session");
      const outsider = await owner.token("outsider-session-token");
      let credential = member;
      const responses: Response[] = [];
      const client = new Client(
        { name: "untrusted-client-name", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        return JSON.parse((result.content as { text: string }[])[0]!.text);
      };
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
            authProvider: { token: async () => credential },
            fetch: async (url, init) => {
              const response = await owner.fetch(new Request(url, init));
              responses.push(response.clone());
              return response;
            },
          }),
        );
        expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
          "command_submit",
        );
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
        );
        const scope = { version: 1, ...owner.scope };
        expect(await call("world_directory", { version: 1 })).toEqual({
          ok: true,
          status: 200,
          value: { version: 1, entries: [expect.objectContaining(owner.scope)] },
        });
        expect(await call("world_status", scope)).toMatchObject({
          ok: true,
          value: { ...scope },
        });
        const commandId = "public-mcp-command";
        const command = {
          ...advanceCommand(
            owner.world,
            commandId,
            owner.world.birth.state.simulationTime + 1000n,
            null,
          ),
          attribution: {
            effectiveActorId: "spoofed-actor",
            initiatorId: "spoofed-persona",
            channel: "spoofed-channel",
            causalRootActionId: "public-mcp-root",
          },
        };
        const submitted = await call("command_submit", {
          schemaVersion: 1,
          ...owner.scope,
          routingEpoch: "1",
          authorityEpoch: "1",
          command: encodeCanonicalNode(command),
        });
        expect(submitted).toMatchObject({ ok: true, status: 200 });
        expect(decodeCanonicalNode(submitted.value)).toMatchObject({
          commandId,
          outcome: "committed",
        });
        const attribution = JSON.parse(
          await owner.sql(
            `SELECT attribution::text FROM clockgrove.command_receipts WHERE command_id='${commandId}'`,
          ),
        );
        expect(attribution).toMatchObject({
          principalId: "principal-runtime",
          personaId: "persona-runtime",
          initiatorId: "persona-runtime",
          effectiveActorId: "persona-runtime",
          channel: `mcp:${TEST_ISSUER}`,
          causalRootActionId: "public-mcp-root",
        });
        const why = await owner.request("/v1/runtime/why", { ...scope, commandId });
        expect(why.status).toBe(200);
        expect(why.body).toMatchObject({ commandId, channel: `mcp:${TEST_ISSUER}` });
        for (const [field, value] of [
          ["tenantId", "foreign-tenant"],
          ["worldId", "foreign-world"],
          ["timelineId", "foreign-timeline"],
        ]) {
          expect(await call("world_status", { ...scope, [field!]: value })).toEqual({
            ok: false,
            status: 403,
            code: "authorization_refused",
          });
        }
        await owner.sql(`UPDATE clockgrove.world_memberships SET
          grants=array_append(grants,'runtime:world-inspect'),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'`);
        const sessionId = decodeConversationSession(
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
              sessionId,
              messageId: "public-mcp-private",
              text: "native-private-mcp-canary",
            })
          ).status,
        ).toBe(200);
        const runId = await owner.sql(
          "SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id='public-mcp-private'",
        );
        await owner.sql(`UPDATE clockgrove.world_memberships SET
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`);
        const receipt = await call("run_receipt", { ...scope, runId });
        expect(receipt.ok).toBe(true);
        expect(
          (receipt.value as RunWalk).runs.map((run) => [
            run.runId,
            run.principalId,
            run.prompt?.text,
          ]),
        ).toEqual([[runId, "principal-runtime", null]]);
        expect(JSON.stringify(receipt)).not.toContain("native-private-mcp-canary");
        credential = outsider;
        expect(await call("world_directory", { version: 1 })).toEqual({
          ok: true,
          status: 200,
          value: { version: 1, entries: [] },
        });
        expect(await call("run_receipt", { ...scope, runId })).toEqual({
          ok: false,
          status: 403,
          code: "authorization_refused",
        });
        await owner.sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
            VALUES ('${owner.scope.tenantId}','principal-outsider');
            INSERT INTO clockgrove.world_memberships
              (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
            SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
              roles,ARRAY['runtime:world-observe','runtime:world-inspect'],
              '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}',now()
            FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
        const secondMemberReceipt = await call("run_receipt", { ...scope, runId });
        expect(secondMemberReceipt.ok).toBe(true);
        expect(
          (secondMemberReceipt.value as RunWalk).runs.map((run) => [run.runId, run.prompt?.text]),
        ).toEqual([[runId, null]]);
        expect(JSON.stringify(secondMemberReceipt)).not.toContain("native-private-mcp-canary");
        credential = member;
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe']",
        );
        expect(await call("run_receipt", { ...scope, runId })).toEqual({
          ok: false,
          status: 403,
          code: "authorization_refused",
        });
        expect((await client.listTools()).tools.some((tool) => tool.name === "talk")).toBe(false);
        // A token from an issuer the world does not trust is refused with the challenge.
        credential = await (await createTestIssuer("https://stranger.example.test")).mint(
          "local-subject",
        );
        await expect(client.listTools()).rejects.toThrow();
        expect(responses.at(-1)!.status).toBe(401);
        credential = outsider;
        await owner.sql(
          "UPDATE clockgrove_management.identity_links SET revoked_at=now() WHERE principal_id='principal-outsider'",
        );
        await expect(client.listTools()).rejects.toThrow();
        expect(responses.at(-1)!.status).toBe(401);
        expect(responses.every((response) => response.headers.get("mcp-session-id") === null)).toBe(
          true,
        );
      } finally {
        await client.close();
      }
    });
  },
  180_000,
);
it.skipIf(!isNativeWorldOwnerChild()).concurrent(
  "serves a 2025-11-25 client statelessly under the same token",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const member = await owner.token("local-reader-session");
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
      );
      const requests: string[] = [];
      const responses: { method: string; response: Response }[] = [];
      const client = new Client(
        { name: "legacy-client", version: "1.0.0" },
        { versionNegotiation: { mode: "legacy" } },
      );
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
            authProvider: { token: async () => member },
            fetch: async (url, init) => {
              const request = new Request(url, init);
              if (request.method === "POST") requests.push(await request.clone().text());
              const response = await owner.fetch(request);
              responses.push({ method: request.method, response: response.clone() });
              return response;
            },
          }),
        );
        expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
        expect(JSON.parse(requests[0]!)).toMatchObject({
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        });
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(["world_status", "world_journal", "event_why", "command_submit"]),
        );
        const scope = { version: 1, ...owner.scope };
        const read = await client.callTool({ name: "world_status", arguments: scope });
        expect(JSON.parse((read.content as { text: string }[])[0]!.text)).toMatchObject({
          ok: true,
          status: 200,
          value: { ...scope },
        });
        // Initialize, initialized, tools/list and tools/call; the optional GET stream is refused.
        expect(
          responses.map(({ method, response }) => `${method} ${response.status}`).sort(),
        ).toEqual(["GET 405", "POST 200", "POST 200", "POST 200", "POST 202"]);
        for (const { response } of responses)
          expect(response.headers.get("mcp-session-id")).toBeNull();
        const outsider = await owner.fetch(
          new Request(`${ORIGIN}/mcp`, {
            method: "POST",
            headers: {
              origin: ORIGIN,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "mcp-protocol-version": "2025-11-25",
            },
            body: requests[0]!,
          }),
        );
        expect(outsider.status).toBe(401);
      } finally {
        await client.close();
      }
    });
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild()).concurrent(
  "streams only scoped journal identifiers to a granted Events client",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.sql(`UPDATE clockgrove.world_memberships SET
        grants=ARRAY['runtime:world-observe','runtime:world-clock','runtime:world-command'],
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`);
      let pollResponse: unknown;
      const events = new EventsClientExtension();
      const client = new Client(
        { name: "journal-reader", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
      );
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
            authProvider: { token: () => owner.token("local-reader-session") },
            fetch: async (url, init) => {
              const request = new Request(url, init);
              const response = await owner.fetchStream(request);
              if (request.headers.get("mcp-method") === EVENTS_POLL_METHOD) {
                pollResponse = await response.clone().json();
              }
              return response;
            },
          }),
        );
        expect((await events.list()).events).toContainEqual(
          expect.objectContaining({
            name: "world.journal",
            delivery: expect.arrayContaining(["push"]),
          }),
        );
        const gaps: (string | null)[] = [];
        const subscribe = (cursor: string | null = null) =>
          events.subscribe({
            name: "world.journal",
            arguments: { ...owner.scope, kind: "weather.changed" },
            delivery: "push",
            cursor,
            onGap: (position) => gaps.push(position),
          });
        await expect(subscribe()).rejects.toMatchObject({ kind: "forbidden" });
        await owner.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
        );
        const poll = await events.subscribe({
          name: "world.journal",
          arguments: { ...owner.scope, kind: "weather.changed" },
          delivery: "poll",
        });
        await poll.cancel();
        expect(pollResponse).toMatchObject({ result: { nextPollMs: 15_000 } });
        const subscription = await subscribe();
        const start = subscription.cursor;
        expect(start).not.toBeNull();
        try {
          const commandId = "journal-stream-rain";
          const submitted = await owner.submit({
            ...advanceCommand(owner.world, commandId, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 1000 },
          });
          expect(submitted.status).toBe(200);
          const eventId = await owner.sql(
            `SELECT event_id FROM clockgrove.events WHERE command_id='${commandId}'
              AND event_type='weather.changed' ORDER BY partition_sequence LIMIT 1`,
          );
          expect(eventId).not.toBe("");
          // The stream reads the journal every 15 seconds, by the test's clock.
          await owner.clock.advance(15_000);
          const event = await subscription[Symbol.asyncIterator]().next();
          expect(event.done).toBe(false);
          expect(event.value.data).toEqual({ ...owner.scope, eventId, commandId });

          const burst = await owner.submit(
            advanceCommand(
              owner.world,
              "journal-burst",
              owner.world.birth.state.simulationTime + 5n * 86_400_000n,
              null,
              { maxInputs: 1024, maxEvents: 4096 },
            ),
          );
          expect(burst.status).toBe(200);
          const count = await owner.sql(
            "SELECT count(*) FROM clockgrove.events WHERE command_id='journal-burst'",
          );
          expect(Number(count)).toBeGreaterThanOrEqual(100);
          const resumed = await subscribe(start);
          try {
            expect(gaps).toEqual([]);
            const first = await resumed[Symbol.asyncIterator]().next();
            expect(first.value.data).toEqual({ ...owner.scope, eventId, commandId });
          } finally {
            await resumed.cancel();
          }
        } finally {
          await subscription.cancel();
        }
      } finally {
        await client.close();
      }
    });
  },
  180_000,
);
