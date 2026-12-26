// test-tier: 0
// test-seconds: 4.9
// test-claim: Principal-wide MCP request and work budgets are reserved durably before the SDK
//   dispatches

import { WorldMcpAdmission } from "@clockgrove/application";
import { PostgreSqlWorldMcpAdmission } from "@clockgrove/persistence";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect } from "vitest";
import { TEST_ISSUER } from "../local/test-issuer.js";
import { handleAdmittedWorldMcpRequest } from "../src/world-mcp-admission.js";
import { fixtureIssuer, issuerAuthentication } from "./living-hall-fixture.js";
import { withClient } from "./world-fixture.js";
import { nativeMcpApplication, nativeMcpCases, nativeMcpClient } from "./world-owner/mcp.js";
import { withNativeWorldOwner } from "./world-owner/native-harness.js";

const fixtureIt = nativeMcpCases("apps/runtime/test/world-mcp-admission.postgres.test.ts");
fixtureIt(
  "reserves durable principal-wide request/work budgets before stateless SDK dispatch",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const environment = owner.fixture.environment;
      const authenticate = issuerAuthentication(environment);
      // A second identity of the same principal: its own token, sharing the principal's budget.
      const secondCredential = await (await fixtureIssuer()).mint("second-subject", {
        expiresIn: 3600,
      });
      let gameReads = 0;
      const application = {
        ...nativeMcpApplication(owner),
        games: {
          async fetch(): Promise<Response> {
            gameReads += 1;
            throw new Error("An exhausted principal reached the game store");
          },
        },
      };
      let pinAfterRollover = false;
      const exchange = (request: Request) =>
        handleAdmittedWorldMcpRequest(
          application,
          new WorldMcpAdmission({
            ...authenticate,
            store: {
              reserve: async (principal, phase, work) => {
                const admitted = await withClient(environment, (client) =>
                  new PostgreSqlWorldMcpAdmission(client).reserve(principal, phase, work),
                );
                // Let PostgreSQL roll the expired window forward, then keep the body
                // charge in that same window even if the UTC minute changes.
                if (pinAfterRollover && phase === "exchange" && admitted) {
                  expect(await counters()).toBe("1|1");
                  await pin();
                  pinAfterRollover = false;
                }
                return admitted;
              },
            },
          }),
          request,
        );
      const raw = async (body: string, credential = "local-reader-session") =>
        exchange(
          new Request("https://world-mcp.internal/mcp", {
            method: "POST",
            headers: {
              authorization: `Bearer ${await owner.token(credential)}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2026-07-28",
              "mcp-method": "tools/list",
            },
            body,
          }),
        );
      const catalog = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "raw-fixture", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      });
      const counters = () =>
        owner.sql(
          "SELECT calls || '|' || work_units FROM clockgrove.world_mcp_budgets WHERE principal_id='principal-runtime'",
        );
      const reset = async () => {
        await owner.sql(
          "UPDATE clockgrove.world_mcp_budgets SET window_start=date_trunc('minute',clock_timestamp()) - interval '1 minute', calls=60, work_units=240 WHERE principal_id='principal-runtime'",
        );
        pinAfterRollover = true;
      };
      const pin = () =>
        owner.sql(
          "UPDATE clockgrove.world_mcp_budgets SET window_start=date_trunc('minute',clock_timestamp()) + interval '1 hour' WHERE principal_id='principal-runtime'",
        );
      await owner.sql(
        "INSERT INTO clockgrove.world_mcp_budgets VALUES ('principal-runtime', date_trunc('minute',clock_timestamp()) + interval '1 hour', 0, 0)",
      );
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'); INSERT INTO clockgrove_management.identity_links VALUES ('${TEST_ISSUER}', 'second-subject', 'identity-runtime-second', 'principal-runtime', NULL)`,
      );
      const { client, connect } = nativeMcpClient(
        "admission-fixture",
        () => owner.token(),
        exchange,
      );
      try {
        await connect();
        expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("world_status");
        const result = await client.callTool({
          name: "world_directory",
          arguments: { version: 1 },
        });
        expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({
          ok: true,
          value: { entries: [{ ...owner.scope }] },
        });
        expect(await counters()).toBe("3|6");
      } finally {
        await client.close();
      }
      const events = new EventsClientExtension();
      const subscriber = new Client(
        { name: "game-quota", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
      );
      try {
        await subscriber.connect(
          new StreamableHTTPClientTransport(new URL("https://world-mcp.internal/mcp"), {
            authProvider: { token: () => owner.token() },
            fetch: (url, init) => exchange(new Request(url, init)),
          }),
        );
        await events.list();
        // The opening exchange takes the final slot, so the first stream check must stop.
        await owner.sql(
          "UPDATE clockgrove.world_mcp_budgets SET calls=59, work_units=118 WHERE principal_id='principal-runtime'",
        );
        await expect(
          events.subscribe({
            name: "game.won",
            arguments: {},
            delivery: "push",
            cursor: null,
            onGap: () => {
              throw new Error("Unexpected game event gap");
            },
          }),
        ).rejects.toMatchObject({ kind: "resourceExhausted" });
        expect(gameReads).toBe(0);
        expect(await counters()).toBe("60|120");
      } finally {
        await subscriber.close();
      }
      await reset();
      expect((await raw(catalog, secondCredential)).status).toBe(200);
      expect(await counters()).toBe("1|2");
      await owner.sql(
        "UPDATE clockgrove.world_mcp_budgets SET calls=59, work_units=118 WHERE principal_id='principal-runtime'",
      );
      expect(
        (await Promise.all([raw(catalog), raw(catalog, secondCredential)]))
          .map((response) => response.status)
          .sort(),
      ).toEqual([200, 429]);
      expect(await counters()).toBe("60|120");
      expect((await raw(catalog, "outsider-session-token")).status).toBe(200);
      expect(await counters()).toBe("60|120");
      await owner.sql(
        `INSERT INTO clockgrove_management.principals (principal_id) VALUES ('guest:admission');
         INSERT INTO clockgrove_management.identity_links VALUES ('${TEST_ISSUER}', 'guest-subject', 'identity-runtime-guest', 'guest:admission', NULL)`,
      );
      const feed = new EventsClientExtension();
      const guest = new Client(
        { name: "guest-bearer", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [feed] },
      );
      const token = await (await fixtureIssuer()).mint("guest-subject", { expiresIn: 3600 });
      try {
        await guest.connect(
          new StreamableHTTPClientTransport(new URL("https://world-mcp.internal/mcp"), {
            authProvider: { token: async () => token },
            fetch: (url, init) => exchange(new Request(url, init)),
          }),
        );
        const speech = (await feed.list()).events.find(({ name }) => name === "visitor.speech");
        expect(speech?.delivery.toSorted()).toEqual(["poll", "push"]);
      } finally {
        await guest.close();
      }
      const beforeRefusal = application.paths.length;
      expect(
        (
          await raw(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "world_status",
                arguments: {
                  version: 1,
                  ...owner.scope,
                  tenantId: "other-tenant",
                  worldId: "other-world",
                  timelineId: "other-timeline",
                },
              },
            }),
          )
        ).status,
      ).toBe(429);
      expect(await (await raw(catalog)).json()).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "mcp_rate_limited" },
      });
      expect(application.paths.length).toBe(beforeRefusal);
      let pulls = 0;
      const exhaustedBody = new ReadableStream(
        {
          pull(controller) {
            pulls += 1;
            controller.enqueue(new TextEncoder().encode(catalog));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      expect(
        (
          await exchange(
            new Request("https://world-mcp.internal/mcp", {
              method: "POST",
              headers: { authorization: `Bearer ${await owner.token()}` },
              body: exhaustedBody,
              duplex: "half",
            } as RequestInit & { duplex: "half" }),
          )
        ).status,
      ).toBe(429);
      expect(pulls).toBe(0);
      expect(application.paths.length).toBe(beforeRefusal);
      await reset();
      // Byte-cost boundary includes the UTF-8 BOM, which TextDecoder omits from its text.
      expect((await raw(`\uFEFF${catalog}${" ".repeat(4096 - catalog.length)}`)).status).toBe(200);
      expect(await counters()).toBe("1|3");
      expect((await raw("x".repeat(128 * 1024 + 1))).status).toBe(413);
      expect(await counters()).toBe("2|36");
      expect((await raw("{not-json")).status).toBe(400);
      expect(await counters()).toBe("3|38");
      await owner.sql(
        "UPDATE clockgrove.world_mcp_budgets SET work_units=239 WHERE principal_id='principal-runtime'",
      );
      expect((await raw(catalog, secondCredential)).status).toBe(429);
      expect(await counters()).toBe("4|240");
      await reset();
      expect((await raw(catalog)).status).toBe(200);
      expect(await counters()).toBe("1|2");
      await owner.sql(
        "UPDATE clockgrove_management.identity_links SET revoked_at=now() WHERE subject='second-subject'",
      );
      expect((await raw(catalog, secondCredential)).status).toBe(401);
      expect(await counters()).toBe("1|2");
      await expect(
        withClient(environment, (connection) =>
          connection.query("UPDATE clockgrove.world_mcp_budgets SET calls=0,work_units=0"),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        withClient(environment, (connection) =>
          connection.query(
            "SELECT * FROM clockgrove.world_mcp_budgets WHERE principal_id='principal-outsider'",
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const beforeUnavailable = application.paths.length;
      await owner.sql(
        "REVOKE EXECUTE ON FUNCTION clockgrove.reserve_world_mcp_request(text, integer) FROM clockgrove_runtime",
      );
      expect(await (await raw(catalog)).json()).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "mcp_admission_unavailable" },
      });
      expect(await counters()).toBe("1|2");
      expect(application.paths.length).toBe(beforeUnavailable);
    });
  },
  180_000,
);
