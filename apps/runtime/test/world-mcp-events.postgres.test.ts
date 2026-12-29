// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: An SDK webhook renews and receives audited journal identifiers only while the grant
//   holds
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { nativeMcpCases } from "./world-owner/mcp.js";
import { withNativeWorldOwner } from "./world-owner/native-harness.js";

const fixtureIt = nativeMcpCases("apps/runtime/test/world-mcp-events.postgres.test.ts");

fixtureIt(
  "renews a signed journal webhook and stops delivering when inspection is revoked",
  async () => {
    const url = "https://receiver.example.test/events";
    const events = new EventsClientExtension({ webhook: { url } });
    const renewal = new EventsClientExtension({ webhook: { url } });
    const commandId = "webhook-rain";
    let callbacks = 0;
    let receive = events.createWebhookHandler();
    await withNativeWorldOwner(
      async (owner) => {
        const makeClient = (extension: EventsClientExtension) =>
          new Client(
            { name: "journal-receiver", version: "1.0.0" },
            { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [extension] },
          );
        const client = makeClient(events);
        const successor = makeClient(renewal);
        const token = await owner.token();
        const leases: { id: string; refreshBefore: string }[] = [];
        const transport = (credential: string) =>
          new StreamableHTTPClientTransport(new URL("https://runtime.example.test/mcp"), {
            authProvider: { token: async () => credential },
            fetch: async (input, init) => {
              const response = await owner.fetchStream(new Request(input, init));
              if (response.headers.get("content-type")?.includes("application/json")) {
                const { result } = (await response.clone().json()) as {
                  result?: (typeof leases)[number];
                };
                if (result?.refreshBefore) leases.push(result);
              }
              return response;
            },
          });
        try {
          await client.connect(transport(token));
          expect((await events.list()).events).toContainEqual(
            expect.objectContaining({
              name: "world.journal",
              delivery: expect.arrayContaining(["poll", "push", "webhook"]),
            }),
          );
          const subscribe = (extension = events) =>
            extension.subscribe({
              name: "world.journal",
              arguments: { ...owner.scope, kind: "weather.changed" },
              delivery: "webhook",
            });
          await owner.sql(`UPDATE clockgrove.world_memberships SET
          grants=ARRAY['runtime:world-observe','runtime:world-clock','runtime:world-command'],
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`);
          await expect(subscribe()).rejects.toMatchObject({ kind: "forbidden" });
          await owner.sql(
            "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect')",
          );
          const original = await subscribe();
          // A single SDK client coalesces identical subscriptions locally.
          const replacement = await owner.token();
          expect(replacement === token).toBe(false);
          await successor.connect(transport(replacement));
          receive = renewal.createWebhookHandler();
          const renewed = await subscribe(renewal);
          expect(leases).toHaveLength(2);
          expect(leases[1]!.id).toBe(leases[0]!.id);
          expect(Date.parse(leases[1]!.refreshBefore)).toBeGreaterThan(
            Date.parse(leases[0]!.refreshBefore),
          );
          const weather = async (commandId: string, rainIntensity: number) => {
            const submitted = await owner.submit({
              ...advanceCommand(owner.world, commandId, 0n, null),
              type: "world.weather.set",
              payload: { schemaVersion: 2, rainIntensity },
            });
            expect(submitted.status).toBe(200);
            const id = await owner.sql(
              `SELECT event_id FROM clockgrove.events WHERE command_id='${commandId}' AND event_type='weather.changed' ORDER BY partition_sequence LIMIT 1`,
            );
            expect(id).not.toBe("");
            return id;
          };
          const audit = (decision: string) =>
            owner.sql(
              `SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject='journal' AND principal_id='principal-runtime' AND decision='${decision}'`,
            );
          const before = Number(await audit("allow"));
          const eventId = await weather(commandId, 1000);
          const iterator = renewed[Symbol.asyncIterator]();
          const event = await iterator.next();
          expect(event.done).toBe(false);
          expect(event.value.data).toEqual({ ...owner.scope, eventId, commandId });
          // The source check and callback dispatch each require an audited read.
          expect(Number(await audit("allow"))).toBeGreaterThanOrEqual(before + 2);
          const denied = Number(await audit("deny"));
          await owner.sql(
            "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-inspect')",
          );
          await weather("webhook-clear", 0);
          await expect(iterator.next()).rejects.toMatchObject({ kind: "forbidden" });
          expect(Number(await audit("deny"))).toBeGreaterThan(denied);
          // Count even callbacks signed with the superseded lease secret.
          expect(callbacks).toBe(1);
          await renewed.cancel();
          await original.cancel();
        } finally {
          await Promise.all([client.close(), successor.close()]);
        }
      },
      {
        eventWebhook: {
          url,
          receive: async (request) => {
            if (request.url !== url) return new Response(null, { status: 403 });
            if ((await request.clone().text()).includes(commandId)) callbacks++;
            return receive(request);
          },
        },
      },
    );
  },
  60_000,
);
