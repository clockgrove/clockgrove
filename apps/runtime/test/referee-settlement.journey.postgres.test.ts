// test-tier: 1
// test-seconds: 15
// test-claim: Each referee reply costs one statement, survives an interrupted act save and checks the current mode before play.
// test-reason: The Worker must use real PostgreSQL connections through the MCP entry point.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { words as decisions } from "./guest-shared-words/decisions.js";
import { guestWorlds, scratch, startWorld } from "./guest-shared-world.js";
import { act, blanks, digits } from "./guest-word-case.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

const reservations =
  "SELECT count(*) FROM clockgrove.usage_reservations WHERE source='private_referee'";
const registerHook = `INSERT INTO clockgrove.usage_admission_hooks (tenant_id,world_id,timeline_id,space_id,principal_id,hook_id,url)
        SELECT DISTINCT tenant_id,world_id,timeline_id,space_id,principal_id,'hook-'||space_id,'https://hooks.example.com/admit' FROM clockgrove.world_memberships WHERE 'owner'=ANY(roles)`;

it("settles one and two calls and a hint on the wire", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "settlement-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  const wait = "I'll just sit here for one minute.";
  const nudge = "Look again.";
  const pointer = "Look down.";
  const say = "Good evening everyone!";
  let revoke = false;
  const holds: string[] = [];
  const choices: string[] = [];
  const claims: string[] = [];
  const trips: RoundTrip[] = [];
  const logs: string[] = [];
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, { delayMs: 0, sent: wire(trips) });
          try {
            return await operation(proxy.port);
          } finally {
            await proxy.close();
          }
        }, options);
      },
    };
    const { call, close } = await startWorld(work, worker, true, undefined, {
      // Keep independent reaction workers off the wire measured for each request.
      database: { fixture, mode: "provision", manualReactions: true },
      onRuntimeLog: (line) => logs.push(line),
      time: "play",
      outbound: async () => {
        holds.push(await adminSql(source.environment, reservations));
        claims.push(
          await adminSql(
            source.environment,
            `SELECT count(*) FROM clockgrove.command_receipts r
           JOIN claim_transactions t ON t.tx=r.xmin JOIN clockgrove.usage_reservations u ON u.session_id=t.session_id
           WHERE r.status='pending' AND r.referee_dispatch IS NOT NULL AND u.source='private_referee'`,
          ),
        );
        choices.push(
          await adminSql(
            source.environment,
            `SELECT count(*) FROM clockgrove.command_receipts r
          JOIN clockgrove.feature_model_calls c ON c.xmin=r.xmin WHERE r.status='pending'
          AND r.referee_answer IS NULL AND r.result#>>'{reply,value,proposal,kind}'='act'`,
          ),
        );
        if (revoke)
          await adminSql(
            source.environment,
            `UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
            WHERE principal_id IN (SELECT principal_id FROM clockgrove.usage_reservations WHERE source='private_referee')`,
          );
        return Response.json({ admit: true });
      },
      refereeScript: {
        [wait]: act("wait", {}, blanks(digits(0, 1, 4))),
        [say]: act("say"),
        [pointer]: act("unused", {}, { first: "no" }),
        [nudge]: act("unused", {}, { first: "no" }),
      },
      policy: {
        games: [
          {
            id: "guided",
            name: "Guided",
            about: "Look around.",
            players: { min: 1, max: 2 },
            start: { on: "players" },
            endings: [
              {
                id: "late",
                name: "Late",
                how: "Five minutes pass.",
                says: "Time is up.",
                when: { is: "elapsed", ms: 300000 },
                result: "neither",
              },
            ],
            hints: [{ nudge, pointer, answer: "Try again." }],
            hintFallback: "Think it over.",
          },
        ],
      },
    });
    try {
      const { token } = (await call("play_join")).value;
      const sql = (query: string) => adminSql(source.environment, query);
      const measure = async (tool: string, args: object, calls: number, interrupted = false) => {
        logs.length = trips.length = holds.length = 0;
        const { value } = await call(tool, { token, ...args });
        const summary = () => logs.find((line) => line.includes('"play_call"'));
        await expect.poll(summary).toBeDefined();
        const metrics = JSON.parse(summary()!);
        expect(metrics).toMatchObject({ tool, modelCalls: calls });
        if (holds.length) expect(metrics.usageHookMs).toBeGreaterThan(0);
        else expect(metrics.usageHookMs).toBe(0);
        const statements = trips.map((t) => t.statement.trim());
        const admissions = statements.flatMap((sql, i) =>
          sql.includes("clockgrove.claim_referee_usage(") ? [i] : [],
        );
        expect(admissions).toHaveLength(calls);
        const finish =
          "SELECT clockgrove.finish_referee_call($1,$2,$3,$4,$5), mode, reason FROM clockgrove.world_mode($6,$7,$8,$9)";
        const settlements = statements.filter((x) => x.includes("finish_referee_call"));
        if (interrupted) {
          // The charge rolls back with the act. Admission must settle it again on its own.
          const combined = statements[admissions[0]! + 1];
          expect(combined).toContain("clockgrove.finish_referee_call($6,$7,$8,$9,$10)");
          expect(combined).toContain("clockgrove.commit_place_batch(");
          expect(settlements).toEqual([combined, finish]);
        } else {
          for (const index of admissions) expect(statements[index + 1]).toBe(finish);
          expect(settlements).toHaveLength(calls);
        }
        expect(
          statements.filter((x) =>
            /settle_referee_usage|INSERT INTO clockgrove.feature_model_calls|record_hint\(|SET referee_answer/.test(
              x,
            ),
          ),
        ).toEqual([]);
        expect(await sql(reservations)).toBe("0");
        return value;
      };
      // Admission has its own exception block (and subtransaction xmin). Capture its top-level xid.
      await sql(`CREATE TABLE claim_transactions(session_id text, tx xid);
        CREATE FUNCTION claim_transaction() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN INSERT INTO public.claim_transactions VALUES (NEW.session_id,pg_current_xact_id()::xid);
        RETURN NEW; END $$;
        CREATE TRIGGER claim_transaction AFTER INSERT ON clockgrove.usage_reservations
        FOR EACH ROW WHEN (NEW.source='private_referee') EXECUTE FUNCTION claim_transaction()`);
      await sql(registerHook);
      expect((await measure("play_act", { words: wait }, 2)).outcome.status).toBe("committed");
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='visitor-words'",
        ),
      ).toBe("2");
      expect(claims).toEqual(["1", "0"]);
      expect(choices).toEqual(["0", "1"]);
      expect(
        await sql(`SELECT count(*) FROM clockgrove.command_receipts r
        JOIN clockgrove.command_receipts c ON c.command_id=r.command_id||':act' AND c.xmin=r.xmin
        WHERE r.status='committed' AND r.referee_answer IS NOT NULL`),
      ).toBe("1");
      // Abort the combined write after settlement and before committing the act.
      await sql(`CREATE FUNCTION interrupt_save() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupted act'; END $$;
        CREATE TRIGGER interrupt_save BEFORE UPDATE ON clockgrove.command_receipts
        FOR EACH ROW WHEN (OLD.referee_answer IS NOT NULL AND NEW.status='committed')
        EXECUTE FUNCTION interrupt_save()`);
      const words = { words: say, key: "speech" };
      expect((await measure("play_act", words, 1, true)).outcome.status).toBe("pending");
      expect(holds).toEqual(["1"]);
      expect(
        await sql(`SELECT count(*) FROM clockgrove.command_receipts r JOIN clockgrove.feature_model_calls c ON c.xmin=r.xmin
        WHERE r.status='pending' AND r.referee_answer IS NOT NULL`),
      ).toBe("1");
      await sql("DROP TRIGGER interrupt_save ON clockgrove.command_receipts");
      expect((await measure("play_act", words, 0)).outcome.status).toBe("committed");
      expect(holds).toEqual([]);
      await call("play_act", { token, action: { kind: "game-start", game: "guided" } });
      expect((await measure("play_hint", { level: "nudge" }, 1)).hint.text).toBe(nudge);
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.hint_requests h JOIN clockgrove.feature_model_calls c ON h.xmin=c.xmin WHERE c.evidence->>'feature'='hint-check'",
        ),
      ).toBe("1");

      await sql(`INSERT INTO clockgrove.usage_budgets (tenant_id,world_id,timeline_id,space_id,scope,category,quantity,period,max_quantity,principal_id)
        SELECT tenant_id,world_id,timeline_id,space_id,'world','model_call','calls','day',5,principal_id FROM clockgrove.usage_admission_hooks`);
      revoke = true;
      const denied = await call("play_hint", { token, level: "pointer" });
      expect(denied.text).not.toContain(pointer);
      expect(await sql(reservations)).toBe("0");
      expect(await sql("SELECT count(*) FROM clockgrove.hint_requests")).toBe("1");
      expect(
        await sql("SELECT calls FROM clockgrove.usage_tallies WHERE category='model_call'"),
      ).toBe("1");
      expect(await sql("SELECT spent_microusd FROM clockgrove.referee_budgets")).toBe("0");
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='hint-check'",
        ),
      ).toBe("2");
    } finally {
      await close();
    }
  });
});

it("leaves no act or reserve after refusal or model failure", async ({ onTestFinished }) => {
  let hooks = 0;
  const { call, fixture } = await (await guestWorlds(onTestFinished))("refusal", true, undefined, {
    time: "play",
    refereeScript: { "Lost.": { refused: "referee-unavailable", afterDispatch: true } },
    outbound: async () => {
      hooks++;
      return Response.json({ admit: false, reason: "subscription_lapsed" });
    },
  });
  const { token } = (await call("play_join")).value;
  const sql = (query: string) => adminSql(fixture!.environment, query);
  const refused = async (words: string, code: string) => {
    expect((await call("play_act", { token, words })).value.outcome).toMatchObject({
      status: "refused",
      code,
    });
    expect(await sql(reservations)).toBe("0");
    // Failed inference records an unchanged ruling. Neither refusal acts on the world.
    expect(
      await sql(`SELECT event_type,payload#>>'{outcome,changed}',payload#>'{effect,transition}'
      FROM clockgrove.journal_events JOIN clockgrove.command_receipts USING (tenant_id,command_id)
      WHERE referee_dispatch IS NOT NULL`),
    ).toBe("visitor.referee|false|null");
  };
  await refused("Lost.", "unavailable");
  await sql(registerHook);
  await refused(scratch, "referee-paused");
  expect(hooks).toBe(1);
  await sql("UPDATE clockgrove.referee_budgets SET limit_microusd=spent_microusd");
  await refused(scratch, "referee-budget");
  expect(hooks).toBe(1);
  expect(
    await sql(
      "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature' LIKE 'visitor-%'",
    ),
  ).toBe("1");
});

it.for(["batch", "alone"])(
  "refuses a typed move when the world pauses after admission (%s)",
  async (path, { onTestFinished }) => {
    const words = "Walk through the north door.";
    if (!("policy" in decisions)) throw new Error("Missing decision fixture");
    const { call, fixture } = await (await guestWorlds(onTestFinished))("pause", true, undefined, {
      time: "play",
      // A resident decision policy sends visitor.move through the lone journal.
      ...(path === "alone" && { policy: { ...decisions.policy } }),
      refereeScript: { [words]: act("move", { exit: "north" }) },
      outbound: async () => {
        await sql(`INSERT INTO clockgrove.world_modes (tenant_id,world_id,timeline_id,space_id,principal_id,mode)
        SELECT tenant_id,world_id,timeline_id,space_id,principal_id,'paused' FROM clockgrove.usage_admission_hooks
        ON CONFLICT (tenant_id,world_id,timeline_id,space_id) DO UPDATE SET mode='paused'`);
        return Response.json({ admit: true });
      },
    });
    const sql = (query: string) => adminSql(fixture!.environment, query);
    const { token } = (await call("play_join")).value;
    await sql(registerHook);
    const moves = () =>
      sql("SELECT count(*) FROM clockgrove.events WHERE payload->>'kind'='moved'");
    const before = await moves();
    expect((await call("play_act", { token, words })).value.outcome).toMatchObject({
      status: "refused",
      code: "world_mode_refused",
    });
    expect(await sql(reservations)).toBe("0");
    expect(await moves()).toBe(before);
  },
);
