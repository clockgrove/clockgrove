// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 17.5
// test-claim: With PostgreSQL away (for two rounds of refusals by default,
//   CLOCKGROVE_PLACE_OUTAGE_SECONDS for a longer outage) a place's owner answers no act, refuses
//   each with Retry-After and writes nothing, then commits every retried act once
import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  type WorldCommandResult,
} from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  commandCounts,
  kernelModel,
  pureStep,
  stateHash,
} from "./world-fixture.js";
import {
  canonicalResponse,
  HELD_PLACE_WRITES,
  holdNextPlaceWrite,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

needsOwnDatabaseServer(
  "it limits and terminates every clockgrove_runtime connection on the server",
);

const FILE = "apps/runtime/test/place-owner-outage.postgres.test.ts";
/**
 * The outage: PostgreSQL refuses every new canonical-role connection (role connection limit 0) and
 * terminates every open one. The gateway reads the caller's standing on that role before it reaches
 * the owner, so a request that arrives during the outage is refused there; the owner's own failure
 * is shown by an act it admitted and stepped whose write PostgreSQL holds when the outage starts.
 */
const OUTAGE =
  "ALTER ROLE clockgrove_runtime CONNECTION LIMIT 0; SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename='clockgrove_runtime'";
const RESTORE = "ALTER ROLE clockgrove_runtime CONNECTION LIMIT -1";
/**
 * Decision (issue 1968): the outage ends after two rounds of refusals by default, as nothing here
 * depends on how long PostgreSQL is away; `CLOCKGROVE_PLACE_OUTAGE_SECONDS=30` keeps it away for at
 * least the 30 seconds acceptance 7 names.
 */
const OUTAGE_SECONDS = Number(process.env.CLOCKGROVE_PLACE_OUTAGE_SECONDS ?? "0");
const OUTAGE_MS = OUTAGE_SECONDS * 1_000;

describe("a place's owner while PostgreSQL is away (issue 1968)", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns the native process and disposable PostgreSQL",
    async () => {
      await runNativeWorldOwnerProcess(FILE);
    },
    OUTAGE_MS + 210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "answers no act during the outage, refuses each with when to retry and writes nothing, then commits every retried act once",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const { world, sql } = owner;
        const model = kernelModel(world);
        const expected = async (command: CommandEnvelope<string, unknown>) => {
          const pure = pureStep(world, model, command);
          return {
            counts: `1|1|${pure.events.length}`,
            value: {
              status: "committed",
              revision: model.state.revision.toString(),
              simulationTime: model.state.simulationTime.toString(),
              complete: pure.complete,
              eventCount: pure.events.length,
              stateHash: await stateHash(model.state),
            },
          };
        };
        /** The command as a client sends it, with the response's retry hint. */
        const post = async (command: CommandEnvelope<string, unknown>) => {
          const response = await owner.fetch(
            new Request(new URL("/v1/runtime/commands", await owner.origin()), {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${await owner.token()}`,
                "x-correlation-id": "native-world-owner",
              },
              body: JSON.stringify({
                schemaVersion: 1,
                ...owner.scope,
                routingEpoch: "1",
                authorityEpoch: "1",
                command: encodeCanonicalNode(command),
              }),
            }),
          );
          return {
            status: response.status,
            retryAfter: response.headers.get("retry-after"),
            body: (await response.json()) as unknown,
          };
        };
        const value = (body: unknown) =>
          (decodeCanonicalNode(canonicalResponse(body)) as WorldCommandResult).value;
        let time: bigint = world.birth.state.simulationTime;
        const act = (key: string) => {
          time += 60_000n;
          return advanceCommand(world, key, time, null);
        };

        // The owner holds the place in memory before PostgreSQL goes away.
        const warm = act("outage-warm");
        const warmed = await expected(warm);
        const answered = await post(warm);
        expect({ status: answered.status, value: value(answered.body) }).toEqual({
          status: 200,
          value: warmed.value,
        });
        const unchanged = await owner.durable();

        // The first act is admitted, stepped into the owner's memory and its batch written; the
        // write is held in PostgreSQL as the outage starts and ends it.
        const acts = ["outage-held", "outage-a", "outage-b", "outage-c"].map(act);
        const wanted = [];
        for (const command of acts) wanted.push(await expected(command));
        const refused = { status: 503, retryAfter: "1", body: { error: "database_unavailable" } };
        await sql(holdNextPlaceWrite("outage_write_held", 60));
        const held = post(acts[0]!);
        await waitForOwnerSql(sql, HELD_PLACE_WRITES, "1");
        await sql(OUTAGE);
        const away = Date.now();
        // The owner answers its own failed write with the refusal, and nobody sees the act.
        expect(await held).toEqual(refused);
        let rounds = 0;
        while (rounds < 2 || Date.now() - away < OUTAGE_MS) {
          // Each round retries when the last one's refusals said to.
          if (rounds > 0)
            await new Promise((resolve) => setTimeout(resolve, Number(refused.retryAfter) * 1_000));
          // Acts that arrive together, as one batch would hold them, and each alone.
          for (const response of await Promise.all(acts.map(post)))
            expect(response).toEqual(refused);
          for (const command of acts) expect(await post(command)).toEqual(refused);
          rounds += 1;
        }
        expect(await owner.durable()).toBe(unchanged);
        for (const command of acts)
          expect(await commandCounts(sql, command.commandId)).toBe("0|0|0");

        await sql(RESTORE);
        for (const [index, command] of acts.entries()) {
          // The first retry after the outage may still meet a connection it ended.
          await expect
            .poll(async () => (await post(command)).status, { timeout: 30_000, interval: 1_000 })
            .toBe(200);
          const again = await post(command);
          expect({ status: again.status, value: value(again.body) }).toEqual({
            status: 200,
            value: wanted[index]!.value,
          });
          expect(await commandCounts(sql, command.commandId)).toBe(wanted[index]!.counts);
        }
        expect(await commandCounts(sql, warm.commandId)).toBe(warmed.counts);
        expect(await sql("SELECT state_hash FROM clockgrove.partition_states")).toBe(
          await stateHash(model.state),
        );
      });
    },
    OUTAGE_MS + 150_000,
  );
});
