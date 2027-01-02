// test-tier: 1
// test-seconds: 16
// test-claim: First and returning shared guests see the same place within the private start and away statement budgets.
// test-reason: The Worker must use real PostgreSQL connections through the MCP entry point.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { guestScope, poster, startWorld } from "./guest-shared-world.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("measures shared joins and returns", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "shared-entry-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  const trips: RoundTrip[] = [];
  const executions: RoundTrip[] = [];
  let syncs = 0;
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, {
            delayMs: 20,
            sent: wire(trips, () => syncs++, executions),
          });
          try {
            return await operation(proxy.port);
          } finally {
            await proxy.close();
          }
        }, options);
      },
    };
    const {
      world,
      call,
      close,
      fixture: guest,
    } = await startWorld(work, worker, true, undefined, {
      database: { fixture, mode: "provision", manualReactions: true },
      time: "play",
    });
    try {
      const reset = async () => {
        for (let seen = -1; seen !== executions.length; await setTimeout(500))
          seen = executions.length;
        executions.length = trips.length = syncs = 0;
      };
      const measure = async (args: Record<string, unknown>, limit: number, statements = limit) => {
        await reset();
        const { value, error } = await call("play_join", args);
        expect(error, value.error).toBe(false);
        expect(syncs).toBeGreaterThan(0);
        expect(syncs).toBeLessThanOrEqual(limit);
        expect(executions.length).toBeLessThanOrEqual(statements);
        expect(value.look.place.id).toBe("beacon.hall");
        expect(value.may.act).toContainEqual({ kind: "wait" });
        return value;
      };
      const first = await measure({ name: "River" }, 6);
      expect(first.perceived).toEqual([]);
      const second = await measure({ name: "Fern" }, 5);
      expect(second.look.people).toMatchObject([{ name: "River" }]);
      const warm = { syncs, statements: executions.length };
      const scope = await guestScope(world.origin, first.token);
      await reset();
      const away = await poster(world.origin)(
        "/v1/runtime/visitors/away",
        { version: 1, ...scope },
        first.token,
      );
      expect(away.ok).toBe(true);
      const report = (await away.json()) as { away: unknown };
      const back = await measure(
        { token: first.token },
        warm.syncs + syncs,
        warm.statements + executions.length,
      );
      // A mutation between the joining view and the report cannot move
      // the report forward. Both statements must share one database snapshot.
      const reportRead = executions.find((row) =>
        row.statement.includes("SELECT stay.part, act.*"),
      );
      expect(reportRead).toBeDefined();
      const connection = executions.filter((row) => row.connection === reportRead?.connection);
      const cut = connection.findLastIndex((row) =>
        row.statement.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ"),
      );
      expect(cut).toBeGreaterThanOrEqual(0);
      const reads = connection.slice(cut + 1, connection.indexOf(reportRead!));
      expect(reads.some((row) => row.statement.includes("clockgrove.look_replay("))).toBe(true);
      expect(reads.some((row) => /^(COMMIT|ROLLBACK)/.test(row.statement))).toBe(false);
      expect(back.personaId).toBe(first.personaId);
      expect(back.look.people).toMatchObject([{ name: "Fern" }]);
      expect(back.away ?? null).toEqual(report.away);

      // Fail only the optional query, after a successful news claim. A
      // COMMIT that silently rolled back would leave the old cursor time.
      const sql = (query: string) => adminSql(guest!.environment, query);
      const seen = "SELECT max(guest_seen_at) FROM clockgrove.member_feed_cursors";
      const prior = await sql(seen);
      await sql(`CREATE FUNCTION public.interrupt_report() RETURNS boolean LANGUAGE plpgsql AS $$
        BEGIN
          IF current_query() LIKE '%SELECT stay.part, act.*%' THEN RAISE SQLSTATE '57014'; END IF;
          RETURN true;
        END $$;
        CREATE POLICY interrupt_report ON clockgrove.journal_events AS RESTRICTIVE
          FOR SELECT USING (public.interrupt_report())`);
      const returned = await call("play_join", { token: first.token });
      expect(returned.error).toBe(false);
      expect(returned.value.look.place.id).toBe("beacon.hall");
      expect(executions.some((row) => row.statement.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(
        true,
      );
      expect(await sql(seen)).not.toBe(prior);
    } finally {
      await close();
    }
  });
});
