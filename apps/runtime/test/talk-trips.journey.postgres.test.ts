// test-tier: 1
// test-seconds: 55
// test-claim: Warm talks check the caller, save each side once and look. A replay adds no speech or history.
// test-reason: Count actual PostgreSQL wire executions through the guest Worker and character owner.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { startWorld } from "./guest-shared-world.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

function placeTrips(executions: readonly RoundTrip[]) {
  const sql = executions.map(({ statement }) => statement.trim().replaceAll(/\s+/gu, " "));
  // Opening begins with the channel lock. The owner finishes by reading the answer artifacts.
  // Count everything outside these transactions, including queries on new connections.
  const open =
    sql.findIndex((statement) => statement.includes("FROM clockgrove.channel_bindings b JOIN")) - 3;
  const lastRead = sql.findLastIndex((statement) =>
    statement.includes("FROM clockgrove.artifact_references AS artifact"),
  );
  expect(sql[open]).toBe("BEGIN");
  expect(sql[open + 2]).toContain("pg_advisory_xact_lock");
  expect(lastRead).toBeGreaterThan(open);
  expect(sql[lastRead + 1]).toBe("COMMIT");
  return [...sql.slice(0, open), ...sql.slice(lastRead + 2)].map((statement) => {
    if (statement.includes("clockgrove.check_caller(")) return "check";
    if (statement.includes("clockgrove.commit_place_batch(")) return "save";
    if (statement.includes("clockgrove.look_hearing(")) return "look";
    return statement;
  });
}

it("saves both sides of each warm talk in two trips", async () => {
  const work = await mkdtemp(join(tmpdir(), "talk-trips-"));
  try {
    const worker = bundleLocalWorker(work);
    const executions: RoundTrip[] = [];
    let measuring = false;
    await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
      const fixture: LocalDatabaseFixture = {
        ...source,
        withLoopbackTransport(operation, options) {
          return source.withLoopbackTransport(async (port) => {
            const proxy = await distantDatabase(port, {
              delayMs: 20,
              distant: () => measuring,
              sent: wire([], undefined, executions),
            });
            try {
              return await operation(proxy.port);
            } finally {
              await proxy.close();
            }
          }, options);
        },
      };
      // Two issuer GETs per guest move, measured before shortening credentials (#3651).
      let lookups = 0;
      const { call, close } = await startWorld(work, worker, true, undefined, {
        onGuestLookup: () => lookups++,
        database: {
          fixture,
          mode: "provision",
          manualReactions: true,
          manualPlayHints: true,
          disableWakeTriage: true,
        },
        time: "play",
        modelsOff: true,
        steadyWeather: true,
      });
      try {
        const { token } = (await call("play_join")).value;
        expect((await call("listen", { token })).value.outcome.status).toBe("committed");
        const talk = async (text: string, talkId?: string) => {
          lookups = 0;
          executions.length = 0;
          const { value } = await call("play_act", {
            token,
            action: { kind: "talk", personId: "beacon.master", text, ...(talkId && { talkId }) },
          });
          expect(value.outcome).toMatchObject({
            status: "committed",
            reply: { text: "I can't talk just now." },
          });
          if (measuring) expect(lookups).toBe(2);
          if (measuring) expect(placeTrips(executions)).toEqual(["check", "save", "save", "look"]);
          return value.outcome;
        };
        measuring = true;
        await talk("Good morning.");
        const question = "How is the weather?";
        const answer = await talk(question);
        await talk("Good evening.");
        measuring = false;
        const record = () =>
          adminSql(
            source.environment,
            `
          SELECT e.payload->>'text', h.summary->>'kind', h.summary->'operands'->>'personId',
                 h.summary->'outcome'->>'status'
            FROM clockgrove.events e
            FULL JOIN clockgrove.player_history h
              ON (e.tenant_id,e.command_id)=(h.tenant_id,h.act_id)
           WHERE (e.event_type='VisitorSpeech' AND e.command_id LIKE 'guest-talk:%')
              OR (e.command_id IS NULL AND h.summary->>'kind'='talk')
           ORDER BY e.journal_position`,
          );
        const saved = await record();
        expect(saved.split("\n")).toEqual([
          "Good morning.|talk|beacon.master|committed",
          "I can't talk just now.|||",
          "How is the weather?|talk|beacon.master|committed",
          "I can't talk just now.|||",
          "Good evening.|talk|beacon.master|committed",
          "I can't talk just now.|||",
        ]);
        expect(await talk(question, answer.talkId)).toEqual(answer);
        expect(await record()).toBe(saved);
      } finally {
        await close();
      }
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
