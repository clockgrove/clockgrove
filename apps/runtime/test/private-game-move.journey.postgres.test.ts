// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A private game's owner reports how far it is from the database and moves to a new
//   object with every game, token and ID counter it had: an act during the move is played once, the
//   old object keeps nothing, and a copy whose move never ended is no owner
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import {
  localWorldSource,
  privateGameDefinition,
  serializePrivateGameDefinition,
} from "../local/world-pack.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";
import { ownerObjectName } from "../src/routing.js";
import { trustedTestContext } from "./trusted-context.js";
import { connectionString } from "./world-fixture.js";
import { untilFact } from "./world-owner/native-harness.js";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve("wrangler/package.json"),
)("miniflare");
const ORIGIN = "https://games.example";
const scope = decodeBrowserScope({
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "space-a",
});
const operator = constructTrustedExecutionContext({
  ...trustedTestContext(),
  ...scope,
  principalId: decodeOpaqueId("principal-a", "PrincipalId"),
  worldMembershipId: decodeOpaqueId("membership-a", "WorldMembershipId"),
  grants: [decodeOpaqueId("runtime:world-operate", "GrantRef")],
});

it("moves a deployed world's private games to a new owner with everything they hold", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "private-game-move-"));
  try {
    await withDisposableDatabase((fixture: LocalDatabaseFixture) =>
      fixture.withLoopbackTransport(async (port) => {
        await applyMigrations(fixture.tools, fixture.environment);
        await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
        const sql = async (query: string): Promise<string> =>
          (await psqlQuery(fixture.tools, fixture.environment, query)).trim();
        // The platform rings an alarm at its own time, and never over RPC; the test can.
        const entry = path.join(root, "worker.ts");
        const runtime = JSON.stringify(
          path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts"),
        );
        await writeFile(
          entry,
          `import { PrivateGameDO as Games } from ${runtime};
         export { default } from ${runtime};
         export class PrivateGameDO extends Games {
           async dataCenter() { return "DFW"; }
           ring() { return this.alarm(); }
           sql(query) { return this.state.storage.sql.exec(query).toArray(); }
           async passOn(seat) {
             if (this.failed) return super.passOn(seat);
             this.failed = true;
             throw new Error("the old owner fails right after the commit");
           }
         }`,
        );
        const [script, source] = await Promise.all([
          bundleLocalWorker(root, entry),
          localWorldSource(path.resolve(import.meta.dirname, "../../../worlds/fixture")),
        ]);
        const { definition } = (await privateGameDefinition(source))!;
        const { tenantId, worldId, timelineId } = scope;
        const bytes = serializePrivateGameDefinition({
          ...definition,
          state: { ...definition.state, tenantId, worldId, timelineId },
        });
        const route = createHash("sha256").update(bytes).digest("hex");
        const world = new Miniflare(
          convertV4MiniflareOptions({
            name: "private-game-move",
            host: "127.0.0.1",
            rootPath: root,
            modulesRoot: path.dirname(script),
            modules: true,
            scriptPath: script,
            compatibilityDate: "2026-10-01",
            compatibilityFlags: ["nodejs_compat"],
            cf: false,
            durableObjects: { PRIVATE_GAME_DO: { className: "PrivateGameDO", useSQLite: true } },
            hyperdrives: {
              HYPERDRIVE: connectionString({
                // Miniflare wants a password, which a trusted socket server ignores.
                PGPASSWORD: randomBytes(16).toString("hex"),
                ...fixture.environment,
                PGPORT: String(port),
              }),
            },
            r2Buckets: ["ASSETS_BUCKET"],
            bindings: {
              RUNTIME_ORIGIN: ORIGIN,
              TRUSTED_ISSUERS: "[]",
              // A deployed world's owners measure themselves; a local one's have no distance.
              PROVIDER_ENVIRONMENT: "ci",
              PRIVATE_GAME_DEFINITION: route,
            },
          }),
        );
        try {
          await world.ready;
          await (await world.getR2Bucket("ASSETS_BUCKET")).put(
            privateGameDefinitionKey(route),
            bytes,
          );
          const games = await world.getDurableObjectNamespace("PRIVATE_GAME_DO");
          const object = (seat: string | null) =>
            games.get(games.idFromName(ownerObjectName(route, seat)));
          const call = async (at: string, token?: string, body?: object) => {
            const response = await world.dispatchFetch(`${ORIGIN}/v1/private-games${at}`, {
              method: body ? "POST" : "GET",
              headers: token ? { authorization: `Bearer ${token}` } : {},
              ...(body ? { body: JSON.stringify(body) } : {}),
            });
            const text = await response.text();
            expect(response.status, `${at}: ${text}`).toBe(200);
            return JSON.parse(text);
          };

          const { answer, token } = await call("", undefined, {});
          const game = `/${answer.gameId}`;
          await call(`${game}/act`, token, { kind: "touch" });
          const { token: other } = await call("", undefined, {});
          const before = await call(`${game}/journal`, token);

          // It is in the operator's list like any other owner, with its distance.
          await untilFact(
            async () =>
              (await sql(
                `SELECT count(*) FROM clockgrove.owner_placements
                WHERE route_name = '${route}' AND kind = 'private-game' AND colo = 'DFW' AND round_trip_ms > 0`,
              )) === "1",
            20_000,
          );

          // A copy whose hand-over never ended: its object asks whose the seat is, and it isn't.
          const orphan = crypto.randomUUID();
          await object(orphan).takeGames(
            { kind: "schema", statements: ["CREATE TABLE x (y)"] },
            null,
          );
          await expect(
            object(orphan).takeGames({ kind: "schema", statements: [] }, null),
          ).rejects.toThrow(/empty store/u);
          await object(orphan).ring();
          await object(orphan).takeGames({ kind: "schema", statements: [] }, null);

          // An ID that was given out and deleted stays used.
          await object(null).sql(
            `INSERT INTO media_desk_jobs (kind, subject, game_id, viewer, tenant_id, world_id, attempts,
             next_at) VALUES ('test', 'x', 'x', 'x', 'x', 'x', 0, 0)`,
          );
          await object(null).sql("DELETE FROM media_desk_jobs");
          const used = "SELECT seq FROM sqlite_sequence WHERE name = 'media_desk_jobs'";

          // A guest waits for news, and another act arrives while the games move.
          const seat = crypto.randomUUID();
          const measurement = { colo: "SEA", roundTripMs: 1 };
          const waiting = call(
            `${game}/perceptions?after=${before.journal.length}&waitMs=25000`,
            token,
          );
          const [moved, during] = await Promise.all([
            object(null).handOver(scope, operator, null, seat, measurement),
            call(`${game}/act`, token, { kind: "touch" }),
          ]);
          expect(moved).toBe("replaced");
          await waiting;
          expect(during.turn).toBe(answer.turn + 2);
          const after = await call(`${game}/journal`, token);
          expect(after.journal.slice(0, before.journal.length)).toEqual(before.journal);
          expect(after.journal).toHaveLength(before.journal.length + 1);
          // The other guest's token still opens their game, and a new game starts beside them.
          expect((await call("", other, {})).gameId).not.toBe(answer.gameId);
          expect((await call(`${game}/act`, token, { kind: "touch" })).turn).toBe(answer.turn + 3);

          // The old object answers only with who the owner is, and has no games to give again.
          expect(await object(null).gamesSeat()).toBe(seat);
          const tables = "SELECT name FROM sqlite_master WHERE name LIKE '%game%'";
          expect(await object(null).sql(tables)).toEqual([]);
          expect(await object(seat).sql(used)).toEqual([{ seq: 1 }]);
          await expect(
            object(null).handOver(scope, operator, null, crypto.randomUUID(), measurement),
          ).rejects.toThrow(`owner moved: ${route} ${seat}`);
          // A move planned for the old owner doesn't move the new one.
          expect(
            await object(seat).handOver(scope, operator, null, crypto.randomUUID(), measurement),
          ).toBe("busy");
          expect(
            await sql(`SELECT seat FROM clockgrove.owner_placements WHERE route_name = '${route}'`),
          ).toBe(seat);
          expect(
            await sql(
              `SELECT string_agg(principal_id || ':' || reason_code, ',')
               FROM clockgrove.runtime_operator_actions WHERE message_id = '${route}'`,
            ),
          ).toBe("principal-a:replaced");
        } finally {
          await world.dispose();
        }
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
