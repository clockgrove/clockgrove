// test-tier: 1
// test-seconds: 9
// test-claim: Guest and member play calls check their caller once, look and act in one visit without HTTP and report the work without player text.
// test-reason: The Worker must use real PostgreSQL connections through the MCP entry point.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { member } from "./account-tools.js";
import { adminSql } from "./admin-sql.js";
import { line, startWorld } from "./guest-shared-world.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("checks the caller once on each play call", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "play-caller-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  const trips: RoundTrip[] = [];
  let roundTrips = 0;
  const logs: string[] = [];
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, {
            delayMs: 0,
            sent: wire(trips, () => roundTrips++),
          });
          try {
            return await operation(proxy.port);
          } finally {
            await proxy.close();
          }
        }, options);
      },
    };
    const { world, call, close } = await startWorld(work, worker, true, undefined, {
      // Keep independent reaction workers off the wire measured for each request.
      database: { fixture, mode: "provision", manualReactions: true },
      onRuntimeLog: (line) => logs.push(line),
      time: "play",
    });
    try {
      const guest = async (name: string, args: Record<string, unknown>) =>
        (await call(name, args)).value;
      const { token: original } = await guest("play_join", { name: "Rue" });
      const sql = (query: string) => adminSql(source.environment, query);
      const expectChecks = (tool: string, count: number) => {
        const checks = trips.filter(({ statement }) =>
          statement.includes("clockgrove.check_caller("),
        );
        expect(checks, tool).toHaveLength(count);
        for (const check of checks) {
          expect(trips.filter(({ connection }) => connection === check.connection)).toEqual([
            check,
          ]);
        }
      };
      const measure = async (ask: typeof guest, token: string) => {
        // Act immediately after joining so the journal and activation hints can reuse connections.
        for (const tool of ["play_act", "play_look", "play_games"]) {
          await sql("UPDATE clockgrove.world_mcp_budgets SET calls=0");
          trips.length = logs.length = roundTrips = 0;
          const value = await ask(tool, {
            token,
            ...(tool === "play_act" && { action: { kind: "sleep", minutes: 1 } }),
          });
          if (tool === "play_act")
            expect(value.outcome?.status, String(value.error)).toBe("committed");
          else if (tool === "play_games") expect(value.playing).toEqual([]);
          else expect(value.look).toBeDefined();
          if (tool !== "play_games") {
            expect(value).toMatchObject({
              look: { place: { id: "beacon.hall" } },
              items: expect.any(Array),
              may: { act: expect.any(Array), undo: expect.any(Boolean) },
              time: expect.anything(),
            });
          }
          const count = (fragment: string) =>
            trips.filter(({ statement }) => statement.includes(fragment)).length;
          expectChecks(tool, 1);
          expect(
            {
              identity: count(
                "link.external_identity_id FROM clockgrove_management.identity_links",
              ),
              principal: count("link.principal_id FROM clockgrove_management.identity_links"),
              workspace: count("clockgrove_management.workspace_memberships"),
              membership: count("clockgrove.world_memberships"),
              guest: count("clockgrove_management.admit_world_guest("),
              reservations: count("clockgrove.reserve_world_mcp_request("),
              played: count("clockgrove.mark_world_played("),
            },
            tool,
          ).toEqual({
            identity: 0,
            principal: 0,
            workspace: 0,
            membership: 0,
            guest: 0,
            reservations: 2,
            played: 1,
          });
          // Exchange and body reserve separately. Only exchange counts toward the call limit.
          expect(await sql("SELECT sum(calls) FROM clockgrove.world_mcp_budgets")).toBe("1");
          const summaries = () =>
            logs.filter((line) => line.includes('"play_call"')).map((line) => JSON.parse(line));
          await expect.poll(summaries).not.toHaveLength(0);
          expect(summaries()).toEqual([
            {
              event: "play_call",
              tool,
              connections: new Set(trips.map((t) => t.connection)).size,
              statements: trips.length,
              roundTrips,
              databaseMs: expect.any(Number),
              placeMs: expect.any(Number),
              modelMs: 0,
              modelCalls: 0,
              usageHookMs: 0,
              retryMs: 0,
              totalMs: expect.any(Number),
              placeVisits: tool === "play_games" ? expect.any(Number) : 1,
              looks: tool === "play_games" ? expect.any(Number) : 1,
              runtimeRequests: tool === "play_games" ? expect.any(Number) : 0,
              placeLoaded: expect.any(Boolean),
              placeInMemory: tool === "play_act" ? expect.any(Boolean) : true,
              packInMemory: true,
            },
          ]);
        }
      };
      await measure(guest, original);
      const other = await guest("play_join", {});
      const text = "Meet me outside.";
      const say = { token: other.token, key: "invite", action: { kind: "say", text } };
      const first = await guest("play_act", say);
      expect(first.outcome?.status).toBe("committed");
      expect(await guest("play_act", say)).toEqual(first);
      const news = await Promise.all([
        guest("play_look", { token: original }),
        guest("play_look", { token: original }),
      ]);
      expect(news.flatMap((answer) => answer.speech)).toEqual([line(other.personaId, text)]);
      const transfer = await guest("make_pass", { token: original });
      const { token } = await guest("use_pass", { pass: transfer.pass, endOld: true });
      expect(await guest("play_look", { token: original })).toMatchObject({
        ok: false,
        status: 401,
        error: "invalid-token",
      });
      const outside = await fetch(new URL("/v1/runtime/visitors/context", world.origin), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "clockgrove-admitted": "1",
          "clockgrove-play-caller": "principal-player",
        },
        body: JSON.stringify({
          version: 1,
          ...world.scope,
          principalId: "principal-player",
          grants: ["runtime:world-command"],
        }),
      });
      expect(outside.status).toBe(401);
      const account = await member(world.origin, world.player.credential);
      const { pass } = await guest("make_pass", { token });
      const signed = await account("use_pass", { pass });
      expect(await guest("play_look", { token })).toMatchObject({
        reason: "This person now plays signed in.",
      });
      expect(typeof signed.token, String(signed.error)).toBe("string");
      await measure(account, signed.token);
      const home = await guest("play_start", { name: "River" });
      const visitor = await account("play_join", { invitation: home.invitation, name: "Fern" });
      expect(visitor.token).toBeDefined();
      const town = `world_id='${world.scope.worldId}'`;
      const townState = () =>
        sql(`
        SELECT to_jsonb(m), (SELECT jsonb_agg(p ORDER BY principal_id)
          FROM clockgrove_management.guest_places p WHERE ${town})
        FROM clockgrove.world_memberships m WHERE ${town} AND principal_id='principal-player'`);
      const visit = async () => {
        const before = await townState();
        expect(before).toBeTruthy();
        trips.length = 0;
        expect((await account("play_look", { token: visitor.token })).look).toBeDefined();
        expectChecks("private look", 2);
        expect(await townState()).toBe(before);
      };
      await visit();
      const look = () => account("play_look", { token: signed.token });
      const update = (fields: string) =>
        sql(
          `UPDATE clockgrove.world_memberships SET ${fields} WHERE ${town} AND principal_id='principal-player'`,
        );
      await update("banned_at=now(), revoked_at=now()");
      expect(await look()).toMatchObject({
        ok: false,
        status: 403,
        error: "player-removed",
        reason: "You were removed from this world.",
      });
      await visit();
      await update("banned_at=NULL, revoked_at=NULL");
      expect((await look()).look).toBeDefined();
      await update("revoked_at=now()");
      expect(await look()).toMatchObject({
        ok: false,
        status: 403,
        error: "authorization_refused",
        reason: "You do not have permission to visit this world.",
      });
    } finally {
      await close();
    }
  });
});
