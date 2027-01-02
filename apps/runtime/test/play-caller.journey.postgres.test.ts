// test-tier: 1
// test-seconds: 9
// test-claim: Guest and member looks and acts send one admission statement on one connection, honor current standing and budgets, and report one place visit without internal HTTP or player text, and export one observation per answer including replay.
// test-reason: The Worker must use real PostgreSQL connections through the MCP entry point.
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { member } from "./account-tools.js";
import { adminSql } from "./admin-sql.js";
import { line, startWorld } from "./guest-shared-world.js";
import { playCollector } from "./play-collector.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("checks the caller once on each play call", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "play-caller-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const collector = await playCollector();
  vi.stubEnv("TELEMETRY_OTLP_ENDPOINT", collector.endpoint);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    collector.close();
  });
  const worker = bundleLocalWorker(work);
  const trips: RoundTrip[] = [];
  const executions: RoundTrip[] = [];
  let roundTrips = 0;
  const logs: string[] = [];
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, {
            delayMs: 0,
            sent: wire(trips, () => roundTrips++, executions),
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
    const { world, call, close } = await startWorld(work, worker, true, undefined, {
      onGuestLookup: () => lookups++,
      // Keep independent reaction workers off the wire measured for each request.
      database: { fixture, mode: "provision", manualReactions: true, manualPlayHints: true },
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
          await sql("UPDATE clockgrove.world_mcp_budgets SET calls=0, work_units=0");
          executions.length = trips.length = logs.length = roundTrips = 0;
          lookups = 0;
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
          if (ask === guest && tool !== "play_games") expect(lookups, tool).toBe(2);
          expectChecks(tool, 1);
          if (tool !== "play_games") {
            const door = executions[0]!;
            expect(door.statement).toContain("clockgrove.check_caller(");
            expect(door.statement).toContain("clockgrove.reserve_world_mcp_request('exchange'");
            expect(door.statement).toContain("clockgrove.reserve_world_mcp_request('body'");
            expect(door.statement).toContain("clockgrove.home_of_space(");
            expect(door.statement).toContain("clockgrove.mark_world_played(");
            expect(door.statement).toContain("clockgrove.prepare_world_act(");
            expect(executions.filter((t) => t.connection === door.connection)).toEqual([door]);
            expect(count("clockgrove.prepare_world_act(")).toBe(1);
            // Only the standalone route ends its select list at routing_epoch.
            const place = executions.findIndex(({ statement }) =>
              statement.includes(
                tool === "play_act"
                  ? "clockgrove.commit_place_batch("
                  : "clockgrove.my_player_mutes(",
              ),
            );
            expect(place).toBeGreaterThan(0);
            expect(
              executions
                .slice(1, place)
                .filter((t) => /AS routing_epoch\s+FROM/iu.test(t.statement)),
            ).toEqual([]);
          }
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
            reservations: tool === "play_games" ? 2 : 1,
            played: 1,
          });
          // One exchange and one started 4 KiB of body work.
          expect(
            await sql("SELECT sum(calls)||'|'||sum(work_units) FROM clockgrove.world_mcp_budgets"),
          ).toBe("1|2");
          const summaries = () =>
            logs.filter((line) => line.includes('"play_call"')).map((line) => JSON.parse(line));
          await expect.poll(summaries).not.toHaveLength(0);
          expect(summaries()).toEqual([
            {
              event: "play_call",
              ...(tool !== "play_games" && { door: { statements: 1, connections: 1 } }),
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
              placeReads: expect.any(Array),
              placeInMemory: tool === "play_act" ? expect.any(Boolean) : true,
              packInMemory: true,
            },
          ]);
        }
      };
      await measure(guest, original);
      // Stay inside one database window even at a minute boundary (12_mcp.sql).
      for (const spent of ["calls=60", "work_units=239"]) {
        await sql(
          `UPDATE clockgrove.world_mcp_budgets SET window_start=now()+interval '1 hour', ${spent}`,
        );
        trips.length = 0;
        expect(await guest("play_look", { token: original })).toMatchObject({
          status: 429,
          error: "mcp_rate_limited",
        });
        expect(trips).toHaveLength(1);
        await sql("UPDATE clockgrove.world_mcp_budgets SET calls=0,work_units=0");
      }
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
      // One earlier act, then a keyed act and its saved answer.
      await expect
        .poll(
          () => collector.calls.filter((c) => c.labels["clockgrove.play.kind"] === "act").length,
        )
        .toBe(3);
      const acts = collector.calls.filter((c) => c.labels["clockgrove.play.kind"] === "act");
      for (const { labels, count, body } of acts) {
        expect(labels).toEqual({
          "clockgrove.world.id": world.scope.worldId,
          "clockgrove.play.kind": "act",
          "clockgrove.play.outcome": "done",
        });
        expect(count).toBe("1");
        for (const value of [text, other.token, original, "Rue"]) expect(body).not.toContain(value);
      }
      expect(
        collector.calls.filter((c) => c.labels["clockgrove.play.outcome"] === "held"),
      ).toHaveLength(2);
      const transfer = await guest("make_pass", { token: original });
      const { token } = await guest("use_pass", { pass: transfer.pass, endOld: true });
      expect(await guest("play_look", { token: original })).toMatchObject({
        ok: false,
        status: 401,
        error: "invalid-token",
      });
      const outside = await fetch(new URL("/v1/runtime/visitors/state", world.origin), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "clockgrove-admitted": "1",
          "clockgrove-play-caller": "principal-player",
        },
        body: JSON.stringify({
          version: 1,
          ...world.scope,
          remember: false,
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
      const endpoint = new URL("/mcp", world.origin);
      const headers = (credential: string) => ({
        authorization: "Bearer " + credential,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      });
      const budget = () =>
        sql(
          "SELECT calls||'|'||work_units FROM clockgrove.world_mcp_budgets WHERE principal_id='principal-player'",
        );
      const reset = () =>
        sql(
          "UPDATE clockgrove.world_mcp_budgets SET calls=0,work_units=0,window_start=now()+interval '1 hour'",
        );
      const limit = 128 * 1024;
      for (const [body, status, charged] of [
        ["{".padEnd(4097), 400, "1|3"],
        ["{".padEnd(limit + 1), 413, "1|33"],
      ] as const) {
        await reset();
        const response = await fetch(endpoint, {
          method: "POST",
          headers: headers(world.player.credential),
          body,
        });
        expect(response.status).toBe(status);
        expect(await budget()).toBe(charged);
      }

      // Keep the stream open. Neither a bad bearer nor a spent budget at the
      // byte limit can depend on the client sending another chunk or EOF.
      const unfinished = (credential: string, prefix: string) =>
        new Promise<number | undefined>((resolve, reject) => {
          const post = request(
            endpoint,
            { method: "POST", headers: headers(credential) },
            (response) => {
              resolve(response.statusCode);
              response.destroy();
              post.destroy();
            },
          );
          post.on("error", reject);
          post.flushHeaders();
          if (prefix) post.write(prefix);
        });
      await reset();
      trips.length = 0;
      expect(await unfinished("invalid", "")).toBe(401);
      expect(trips).toHaveLength(0);
      await sql("UPDATE clockgrove.world_mcp_budgets SET work_units=239");
      await sql("UPDATE clockgrove_birth.kept_worlds SET played_at='epoch'");
      const act = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "play_act",
          arguments: { token: signed.token, action: { kind: "sleep", minutes: 1 } },
        },
      });
      await sql("UPDATE clockgrove.world_mcp_budgets SET calls=60");
      expect(await unfinished(world.player.credential, act.padEnd(limit))).toBe(429);
      await expect
        .poll(
          () =>
            collector.calls.filter(
              ({ labels }) =>
                labels["clockgrove.play.kind"] === "act" &&
                labels["clockgrove.play.outcome"] === "held" &&
                labels["clockgrove.world.id"] === world.scope.worldId,
            ).length,
        )
        .toBe(1);
      await reset();
      await sql("UPDATE clockgrove.world_mcp_budgets SET work_units=239");
      trips.length = 0;
      expect(await unfinished(world.player.credential, act.padEnd(limit))).toBe(429);
      expect(trips).toHaveLength(1);
      expect(await budget()).toBe("1|240");
      expect(
        await sql("SELECT count(*) FROM clockgrove_birth.kept_worlds WHERE played_at>'epoch'"),
      ).toBe("0");
      await reset();
      await sql("UPDATE clockgrove.world_mcp_budgets SET work_units=239");
      expect(await unfinished(world.player.credential, "{".padEnd(limit))).toBe(429);
      expect(await budget()).toBe("1|240");
      await reset();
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
        await sql("UPDATE clockgrove_birth.kept_worlds SET played_at='epoch'");
        trips.length = 0;
        expect((await account("play_look", { token: visitor.token })).look).toBeDefined();
        expectChecks("private look", 1);
        expect(
          await sql("SELECT count(*) FROM clockgrove_birth.kept_worlds WHERE played_at>'epoch'"),
        ).toBe("1");
        expect(await townState()).toBe(before);
      };
      await visit();
      // A move needs the revision after the place has lived through any rest.
      executions.length = 0;
      const move = await account("play_act", {
        token: visitor.token,
        action: { kind: "go", exit: "north" },
      });
      expect(move.outcome?.status, JSON.stringify(move.outcome)).toBe("committed");
      const write = executions.findIndex(({ statement }) =>
        statement.includes("clockgrove.commit_place_batch("),
      );
      expect(write).toBeGreaterThan(0);
      expect(executions[0]?.statement).toContain("clockgrove.check_caller(");
      expect(
        executions
          .slice(1, write)
          .filter(({ statement }) => statement.includes("SELECT state.revision::text AS revision")),
      ).toHaveLength(0);
      const look = () => account("play_look", { token: signed.token });
      const update = (fields: string) =>
        sql(
          `UPDATE clockgrove.world_memberships SET ${fields} WHERE ${town} AND principal_id='principal-player'`,
        );
      await update("grants=array_remove(grants,'runtime:world-command')");
      expect(await look()).toMatchObject({ ok: false, status: 403 });
      await update("grants=array_append(grants,'runtime:world-command')");
      expect((await look()).look).toBeDefined();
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
      await update("revoked_at=NULL");
      expect((await look()).look).toBeDefined();
      await sql(
        `SELECT clockgrove.suspend_visitor('${world.scope.tenantId}','${world.scope.worldId}','principal-player')`,
      );
      expect(await look()).toMatchObject({ ok: false, status: 403, error: "player-removed" });
    } finally {
      await close();
    }
  });
});
