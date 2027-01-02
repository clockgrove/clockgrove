// test-tier: 1
// test-seconds: 55
// test-claim: Warm talks check the caller, save each side once and look. A replay adds no speech or history. Undo releases a warm binding and new sessions take the sanction lock before partition locks. Deleted threads give a permanent fallback.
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

/** The place checks the caller, saves each side once and looks. The character needs one trip each to begin, load and answer. */
const TRIPS = ["check", "save", "begin", "ready", "answer", "save", "look"];

function trips(executions: readonly RoundTrip[]) {
  // The cold owner's load overlaps the place save.
  const sql = executions
    .map(({ statement }) => statement)
    .filter((statement) => !statement.includes("clockgrove.talk_load("));
  const names = {
    "clockgrove.turn_retrieval_candidates(": "rank",
    "clockgrove.talk_begin(": "begin",
    "clockgrove.talk_ready(": "ready",
    "clockgrove.talk_commit(": "answer",
    "clockgrove.check_caller(": "check",
    "clockgrove.commit_place_batch(": "save",
    "clockgrove.look_hearing(": "look",
  };
  const named = sql.map(
    (statement) =>
      Object.entries(names).find(([name]) => statement.includes(name))?.[1] ?? statement,
  );
  // The ranking is sent beside the character's own statements and may arrive before or after them.
  expect(named.filter((name) => name === "rank")).toHaveLength(1);
  return named.filter((name) => name !== "rank");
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
        const talk = async (text: string, talkId?: string, player = token) => {
          lookups = 0;
          executions.length = 0;
          const { value } = await call("play_act", {
            token: player,
            action: { kind: "talk", personId: "beacon.master", text, ...(talkId && { talkId }) },
          });
          expect(value.outcome).toMatchObject({
            status: "committed",
            reply: { text: "I can't talk just now." },
          });
          if (measuring) expect(lookups).toBe(2);
          if (measuring) expect(trips(executions)).toEqual(TRIPS);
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

        const mine = (await call("play_start", { token, key: "warm-thread" })).value.token;
        const sql = (statement: string) => adminSql(source.environment, statement);
        await talk("Before undo.", undefined, mine);
        expect((await call("play_undo", { token: mine, key: "back" })).value.outcome.status).toBe(
          "committed",
        );
        const states = () =>
          sql(`SELECT state,message_count FROM clockgrove.conversation_sessions
          WHERE actor_id='beacon.master' ORDER BY state,message_count`);
        expect(await states()).toBe("active|6\narchived|2");
        await talk("After undo.", undefined, mine);
        expect(
          executions.filter(({ statement }) => statement.includes("clockgrove.check_caller(")),
        ).toHaveLength(1);
        expect(await states()).toBe("active|2\nactive|6\narchived|2");
        await sql(
          "UPDATE clockgrove.conversation_sessions SET state='deleted' WHERE state='active' AND message_count=2",
        );
        await talk("After deletion.", undefined, mine);
        expect(await states()).toBe("active|6\narchived|2\ndeleted|2");
        // Observe the lock before the session guard can acquire any partition.
        await sql(`CREATE FUNCTION clockgrove.check_sanction_lock() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NOT EXISTS (SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'
              AND granted AND mode='ExclusiveLock' AND objid=hashtext('principal-sanction:'||NEW.tenant_id||':'||NEW.world_id||':'||clockgrove.runtime_principal_id())::oid)
            THEN RAISE EXCEPTION 'missing sanction lock'; END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER a_check_lock BEFORE INSERT ON clockgrove.conversation_sessions
          FOR EACH ROW EXECUTE FUNCTION clockgrove.check_sanction_lock()`);
        const other = (await call("play_start", { token, key: "lock-order" })).value.token;
        await talk("Another guest.", undefined, other);
        expect(await states()).toBe("active|2\nactive|6\narchived|2\ndeleted|2");
      } finally {
        await close();
      }
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
