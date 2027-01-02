// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Command, inspector and operator correlations are transaction-local in real PostgreSQL
//   activity, including denials and reused connections.
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type PostgreSqlClient,
  withAtomicWorldCommands,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local database helper has no declarations.
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlRuntimeOperator } from "../src/inspector.js";
import { PostgreSqlRuleFiringInspector } from "../src/rule-inspector.js";
import { RuntimeWorker } from "../src/worker.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { livingHallAuthentication } from "./living-hall-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("attributes command, inspector and operator transactions to only their request and resets reused connections", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld();
    const provisioned = await provisionTestWorld(fixture, world, "principal-secret-sentinel");
    const truth = truthOf(fixture);
    const auth = livingHallAuthentication(provisioned);
    auth.grant("runtime:world-inspect");
    auth.grant("runtime:world-operate");
    auth.grant("runtime:world-command");
    await withClient(fixture.environment, async (client) => {
      const { pid } = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as {
        pid: number;
      };
      const applicationName = () =>
        truth(`SELECT application_name FROM pg_stat_activity WHERE pid = ${pid}`);
      const baseline = await applicationName();
      let expected = "correlation-command";
      let statements = 0;
      const observed: PostgreSqlClient = {
        query: async (sql, values) => {
          // One statement that is its own transaction is over once it answers: it says the name itself.
          if (sql.includes("clockgrove.prepare_world_act(")) {
            const named = `SELECT asked.*, current_setting('application_name') AS named FROM (${sql}) AS asked`;
            const result = await client.query(named, values);
            expect(result.rows).toMatchObject([{ named: expected }]);
            expect(await applicationName()).toBe(baseline);
            statements++;
            return result;
          }
          const result = await client.query(sql, values);
          if (sql.includes("clockgrove.")) {
            expect(await applicationName()).toBe(expected);
            statements++;
          }
          if (sql === "COMMIT" || sql === "ROLLBACK")
            expect(await applicationName()).toBe(baseline);
          return result;
        },
      };
      const command = advanceCommand(
        world,
        "correlation-proof",
        world.birth.state.simulationTime + 1n,
        world.birth.state.revision,
      );
      const request = commandRequest(provisioned, {
        ...command,
        context: {
          ...command.context,
          correlationId: decodeOpaqueId("correlation-command", "CorrelationId"),
        },
      });
      const owner = new PostgreSqlCommandOwner(observed);
      const identified = await auth.authenticator.identify(
        new Request("http://runtime.test", {
          method: "POST",
          headers: {
            authorization: "Bearer hall-inspect",
            "content-type": "application/json",
            "x-correlation-id": expected,
          },
          body: JSON.stringify({ ...auth.scope, commandId: command.commandId }),
        }),
      );
      const context = await auth.authenticator.authorize(
        identified,
        undefined,
        "runtime:world-command",
      );
      const route = await owner.reader.route(
        { ...provisioned.authorization, correlationId: context.correlationId },
        auth.scope,
      );
      const input = {
        scope: auth.scope,
        epochs: { routingEpoch: route.routingEpoch, authorityEpoch: route.routingEpoch },
        command: request.command,
      };
      expect((await owner.submit(input, context)).outcome).toBe("committed");
      expected = "correlation-retry";
      const retry = await owner.prepareBuilt(
        auth.scope,
        context.principalId,
        command.commandId,
        (fields) => ({
          ...input,
          epochs: fields.epochs,
          command: {
            ...input.command,
            issuedAt: fields.issuedAt ?? input.command.issuedAt,
            context: {
              ...input.command.context,
              ...fields.context,
              correlationId: decodeOpaqueId(
                fields.context?.correlationId ?? "correlation-retry",
                "CorrelationId",
              ),
            },
          },
        }),
        { correlationId: decodeOpaqueId(expected, "CorrelationId") },
      );
      expect(retry.stored?.outcome).toBe("committed");
      expect(retry.input?.command.context.correlationId).toBe("correlation-command");
      expect(statements).toBeGreaterThan(0);
      const operator = new PostgreSqlRuntimeOperator(
        observed,
        async () => {
          throw new Error("missing message cannot publish");
        },
        async () => {
          throw new Error("missing message cannot reconcile");
        },
        async () => {
          throw new Error("a message is no owner");
        },
      );
      const worker = new RuntimeWorker(auth.authenticator, {
        getSpace: () => {
          throw new Error("inspection cannot route a command");
        },
        ruleFirings: new PostgreSqlRuleFiringInspector(observed),
        operator: {
          inspect: (input, context) => operator.act(input, context),
          deny: (input, principalId, denial, correlationId) =>
            operator.deny(input, principalId, denial, correlationId),
        },
      });
      const post = (path: string, fields: object, correlationId: string) =>
        worker.fetch(
          new Request(`http://runtime.test/v1/runtime/${path}`, {
            method: "POST",
            headers: {
              authorization: "Bearer hall-inspect",
              "content-type": "application/json",
              "x-correlation-id": correlationId,
            },
            body: JSON.stringify({ ...auth.scope, ...fields }),
          }),
        );
      const firing = { version: 1, ruleFiringId: `rule-firing:${"a".repeat(64)}` };
      const action = {
        schemaVersion: 1,
        action: "repair-publication",
        messageId: "payload-secret-sentinel:dispatch:world-reactions",
      };
      for (const [path, fields, id, status] of [
        ["rule-firings/read", firing, "correlation-inspector", 404],
        ["actions", action, "correlation-operator", 404],
      ] as const) {
        expected = id;
        statements = 0;
        expect((await post(path, fields, id)).status).toBe(status);
        expect(statements).toBeGreaterThan(0);
        expect(await applicationName()).toBe(baseline);
      }
      auth.revoke();
      for (const [path, fields] of [
        ["rule-firings/read", firing],
        ["actions", action],
      ] as const) {
        expected = "correlation-denied";
        statements = 0;
        expect((await post(path, fields, expected)).status).toBe(403);
        expect(statements).toBeGreaterThan(0);
      }
      statements = 0;
      const malformed = await post("rule-firings/read", firing, "");
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toEqual({ error: "invalid_inspection_request" });
      expect(statements).toBe(0);
      const authorization = {
        ...provisioned.authorization,
        correlationId: decodeOpaqueId("correlation-outer", "CorrelationId"),
      };
      expected = "correlation-outer";
      statements = 0;
      expect(await new PostgreSqlCommandOwner(observed).mode(auth.scope, authorization)).toEqual({
        mode: "active",
        reason: null,
      });
      expect(statements).toBe(1);
      expect(await applicationName()).toBe(baseline);
      await withAtomicWorldCommands(client, authorization, async (scoped) => {
        await withClientTransaction(
          scoped,
          {
            authorization: {
              ...authorization,
              correlationId: decodeOpaqueId("correlation-inner", "CorrelationId"),
            },
          },
          async () => expect(await applicationName()).toBe("correlation-inner"),
        );
        expect(await applicationName()).toBe("correlation-outer");
      });
      expect(await applicationName()).toBe(baseline);
      await expect(
        withClientTransaction(client, { authorization }, async () => {
          expect((await client.query("SHOW application_name")).rows).toEqual([
            { application_name: "correlation-outer" },
          ]);
          expect(await applicationName()).toBe("correlation-outer");
          await client.query("SELECT 1 / 0");
        }),
      ).rejects.toMatchObject({ code: "22012" });
      expect(await applicationName()).toBe(baseline);
    });
  });
});
