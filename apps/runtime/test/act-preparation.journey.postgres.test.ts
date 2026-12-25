// test-tier: 0
// test-seconds: 8
// test-claim: A repeated act from a signed-in caller opens one database connection and makes one
//   round trip on it before its place writes it, and one whose database lacks the function still acts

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

/** Reads each connection's frontend messages (PostgreSQL protocol 3.0) as its chunks arrive. */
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
    await runNativeWorldOwnerProcess("apps/runtime/test/act-preparation.journey.postgres.test.ts");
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
        const act = async () => {
          const key = `asked-once-${++acts}`;
          const { status, body } = await owner.submit({
            ...advanceCommand(owner.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: acts * 100 },
          });
          expect(status, JSON.stringify(body)).toBe(200);
        };
        /** What an act sent before its place's batch, which carries the act once it is stepped. */
        const before = async () => {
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
        const repeated = await before();
        // Written past the run's console filter: the counts are the change's evidence.
        process.stdout.write(`act-preparation ${JSON.stringify(repeated, null, 1)}\n`);
        expect(repeated).toEqual({
          connections: 1,
          statements: [
            "SELECT * FROM clockgrove.prepare_world_act($1, $2, $3, $4, $5, $6, $7, $8::bytea, $9)",
          ],
        });

        // Code deployed ahead of the database's upgrade asks its questions apart, and still acts.
        const rename = (from: string, to: string) =>
          owner.sql(`ALTER FUNCTION clockgrove.${from} RENAME TO ${to}`);
        await rename("prepare_world_act", "not_yet");
        expect((await before()).statements.length).toBeGreaterThan(1);
        await rename("not_yet", "prepare_world_act");
        expect(await before()).toEqual(repeated);
      },
      { databaseDelay: { delayMs: 0, sent: wire(trips) } },
    );
  },
  120_000,
);
