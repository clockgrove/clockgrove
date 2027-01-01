// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A cold alarm claims once, a warm idle alarm sends nothing and a due alarm saves its advance.

import { decodeClockCommand, executeWorldCommand } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { expect, it, onTestFinished, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { type DurableObjectState, SpaceDO } from "../src/cloudflare-adapters.js";
import { injectRuntimeComposition, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { runtimeRouteName } from "../src/routing.js";
import { openTown, packBirth, partitionOf, start } from "./kept-world-fixture.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { advanceCommand, commandRequest, connectionString, withClient } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("counts executions from a place alarm", async () => {
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { sql, submit, target, route, identity, authorization, provisioned } =
      await visitorFixture(fixture, "two-players");
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "act",
      requestId: "act",
      codeVersion: "test",
      protocolVersion: 1,
    });

    expect((await submit("join")).outcome).toBe("committed");
    injectRuntimeComposition(() => ({ authentication: { codeVersion: "test" } }) as never);
    vi.stubGlobal("fetch", async () => new Response(""));
    onTestFinished(() => {
      injectRuntimeComposition(undefined);
      vi.unstubAllGlobals();
    });
    await fixture.withLoopbackTransport(async (port) => {
      const executions: RoundTrip[] = [];
      const proxy = await distantDatabase(port, {
        delayMs: 0,
        sent: wire([], undefined, executions),
      });
      try {
        const running: Promise<unknown>[] = [];
        const state = ownerState(await runtimeRouteName("space", scope), running);
        await state.storage.put("clock-alarm-scope", scope);
        const queue = { send: async () => undefined, sendBatch: async () => undefined };
        let wall = 1700000000000n;
        const now = () => wall;
        const makeOwner = (storage = state) =>
          new (class extends SpaceDO {
            protected override now() {
              return wall;
            }
          })(storage, {
            HYPERDRIVE: {
              connectionString: connectionString({
                ...fixture.environment,
                PGPORT: String(proxy.port),
                PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
              }),
            },
            WORLD_CATCH_UP_WORKFLOW: { create: async () => undefined },
            WORLD_REACTIONS_QUEUE: queue,
            COGNITIVE_INDEXING_QUEUE: queue,
          } as unknown as RuntimeEnvironment);
        let owner = makeOwner();
        const settle = async () => {
          while (running.length) await Promise.all(running.splice(0));
        };
        const alarm = async () => {
          executions.length = 0;
          await owner.alarm();
          // Delivery, rules and hints run under waitUntil after the alarm returns.
          const sent = executions.map(({ statement }) =>
            statement.includes("clockgrove.commit_place_batch")
              ? "save"
              : statement.includes("clockgrove.claim_alarm(")
                ? "claim"
                : statement.includes("clockgrove.world_awaits_news")
                  ? "rest"
                  : statement,
          );
          await settle();
          return sent;
        };
        const cold = await alarm();
        expect(await alarm()).toEqual([]);
        const resume = (world: typeof provisioned) =>
          withClient(fixture.environment, async (raw) => {
            for (const [type, payload] of [
              [
                "SetClockPolicy",
                {
                  schemaVersion: 1,
                  simulationMillisecondsPerWallMillisecond: 1,
                  catchUpCapMs: 86400000n,
                },
              ],
              ["ResumeWorld", { schemaVersion: 1 }],
            ] as const)
              await executeWorldCommand(
                {
                  ...commandRequest(world, {
                    ...advanceCommand(world.world, type, 0n, null),
                    type,
                    payload,
                  }),
                  clockCommand: decodeClockCommand(type, payload),
                  trustedWallTime: now,
                },
                {
                  journal: new PostgreSqlWorldCommandJournal(raw),
                  behavior: world.behavior,
                },
              );
          });

        await resume(provisioned);
        // Drain the fixture’s already overdue minute before measuring a single new deadline.
        owner = makeOwner();
        const overdue = await alarm();
        expect(overdue).toEqual(["claim", "save"]);
        const result = await owner.submitWorldCommand(
          {
            scope,
            epochs: { routingEpoch: 0n, authorityEpoch: 0n },
            command: {
              ...advanceCommand(provisioned.world, "warm", 0n, null),
              type: "visitor.say",
              payload: { schemaVersion: 1, text: "hello" },
            },
          },
          context,
        );
        await settle();
        const warm = await alarm();
        wall += 61000n;
        const due = await alarm();
        expect(result).toMatchObject({ ok: true, value: { outcome: "committed" } });
        expect(cold).toEqual(["claim"]);
        expect(warm).toEqual([]);
        expect(due).toEqual(["save"]);
        expect(await sql("SELECT horizon FROM clockgrove.clock_admissions")).toBe("161000");
        await openTown(fixture, 1);
        const privatePlace = await withClient(fixture.environment, async (client) =>
          partitionOf(
            fixture,
            provisioned.world,
            await start(client, packBirth(provisioned.world), "alone"),
          ),
        );
        await resume(privatePlace);
        const { partition } = privatePlace;
        const privateScope = { ...partition.target, spaceId: partition.route.spaceId };
        const privateState = ownerState(await runtimeRouteName("space", privateScope), running);
        await privateState.storage.put("clock-alarm-scope", privateScope);
        owner = makeOwner(privateState);
        expect(await alarm()).toEqual(["claim", "rest", "save"]);
      } finally {
        await proxy.close();
      }
    });
  });
});

function ownerState(name: string, running: Promise<unknown>[]): DurableObjectState {
  const kept = new Map<string, unknown>();
  const storage: DurableObjectState["storage"] = {
    get: async <T>(key: string) => kept.get(key) as T | undefined,
    put: async (key, value) => void kept.set(key, value),
    delete: async (key: string) => kept.delete(key),
    getAlarm: async () => null,
    setAlarm: async () => undefined,
    deleteAlarm: async () => undefined,
    list: async () => new Map(),
    sync: async () => undefined,
    transaction: async (operation) => operation(storage),
  };
  return {
    id: { name, toString: () => name },
    ...{ storage, abort: () => undefined, blockConcurrencyWhile: (operation) => operation() },
    waitUntil: (work: Promise<unknown>) => void running.push(work),
  };
}
