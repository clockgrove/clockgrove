// test-tier: 0
// test-seconds: 8
// test-claim: A repeated act from a signed-in caller opens one database connection and makes one
//   round trip on it before its place writes it, a refund with its grant too, and is refused
//   without the function that asks

import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

/** Decision: 500 ms without a message on any connection is a quiet wire; a local query takes under 10. */
const QUIET_MS = 500;

/** A round trip as PostgreSQL's wire has it: the client's messages up to one `Sync` or `Query`. */
interface RoundTrip {
  readonly connection: number;
  readonly statement: string;
}

/**
 * Reads each connection's frontend messages (PostgreSQL protocol 3.0) as its chunks arrive.
 * See docs/adr/clockgrove-adr-test-session-reuse.md, "Counting statements".
 */
function wire(trips: RoundTrip[]) {
  const unread = new Map<number, Buffer>();
  const started = new Set<number>();
  const statement = new Map<number, string>();
  return (connection: number, chunk: Buffer) => {
    let bytes = Buffer.concat([unread.get(connection) ?? Buffer.alloc(0), chunk]);
    for (;;) {
      // The startup message alone has no type before its length.
      const typed = started.has(connection) ? 1 : 0;
      if (bytes.length < typed + 4) break;
      const end = typed + bytes.readInt32BE(typed);
      if (bytes.length < end) break;
      const type = typed === 0 ? "startup" : String.fromCharCode(bytes[0] ?? 0);
      const [first = "", second = ""] = bytes.toString("utf8", typed + 4, end).split("\0");
      if (type === "P") statement.set(connection, second);
      if (type === "Q") statement.set(connection, first);
      if (type === "Q" || type === "S")
        trips.push({ connection, statement: statement.get(connection) ?? "" });
      started.add(connection);
      bytes = bytes.subarray(end);
    }
    unread.set(connection, bytes);
  };
}

it.skipIf(isNativeWorldOwnerChild())(
  "owns a native runtime and disposable PostgreSQL",
  async () => {
    await runNativeWorldOwnerProcess(
      "apps/runtime/test/act-preparation.journey.postgres.test.ts",
      "fixture/reference",
    );
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "a repeated act asks PostgreSQL once before its place writes it",
  async () => {
    const trips: RoundTrip[] = [];
    await withNativeWorldOwner(
      async (owner) => {
        let acts = 0;
        const send = () =>
          owner.submit({
            ...advanceCommand(owner.world, `asked-once-${++acts}`, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: acts * 100 },
          });
        const act = async () => {
          const { status, body } = await send();
          expect(status, JSON.stringify(body)).toBe(200);
        };
        /** What an act sent before its place's batch, which carries the act once it is stepped. */
        const before = async (act: () => Promise<void>) => {
          // The act before this one is answered while work its commit started still asks PostgreSQL.
          for (let seen = -1; seen !== trips.length; await setTimeout(QUIET_MS))
            seen = trips.length;
          trips.length = 0;
          await act();
          const write = trips.findIndex(({ statement }) =>
            statement.includes("commit_place_batch"),
          );
          expect(write).toBeGreaterThan(-1);
          const asked = trips.slice(0, write);
          return {
            connections: new Set(asked.map(({ connection }) => connection)).size,
            statements: asked.map(({ statement }) => statement.replaceAll(/\s+/gu, " ").trim()),
          };
        };

        // The first act signs the caller in and loads the place; the next ones repeat it.
        await act();
        const repeated = await before(act);
        // Written past the run's console filter: the counts are the change's evidence.
        process.stdout.write(`act-preparation ${JSON.stringify(repeated, null, 1)}\n`);
        const once = {
          connections: 1,
          statements: [
            "SELECT * FROM clockgrove.prepare_world_act($1, $2, $3, $4, $5, $6, $7, $8::bytea, $9, $10)",
          ],
        };
        expect(repeated).toEqual(once);

        // A refund asks for its purchase's grant in the same call.
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-purchase')
            WHERE principal_id = 'principal-runtime'`,
        );
        const purchase = async (action: "grant" | "refund") => {
          const { status, body } = await owner.request("/v1/runtime/purchases", {
            version: 1,
            ...owner.scope,
            action,
            purchaseId: "asked-once",
            principalId: "principal-runtime",
            objectId: "fixture.household-food",
            resourceKind: "food",
            quantity: 2,
          });
          expect(status, JSON.stringify(body)).toBe(200);
        };
        await purchase("grant");
        expect(await before(() => purchase("refund"))).toEqual(once);

        // An upgraded database without the function has failed: the act is refused, and nothing written.
        const receipts = () => owner.sql("SELECT count(*) FROM clockgrove.command_receipts");
        const written = await receipts();
        const rename = (from: string, to: string) =>
          owner.sql(`ALTER FUNCTION clockgrove.${from} RENAME TO ${to}`);
        await rename("prepare_world_act", "gone");
        expect(await send()).toEqual({ status: 500, body: { error: "world_command_failed" } });
        expect(await receipts()).toBe(written);
        await rename("gone", "prepare_world_act");
        expect(await before(act)).toEqual(once);
      },
      { databaseDelay: { delayMs: 0, sent: wire(trips) } },
    );
  },
  120_000,
);
