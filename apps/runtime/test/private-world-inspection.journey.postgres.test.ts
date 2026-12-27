// test-tier: 1
// test-seconds: 40
// test-claim: A town owner pages pseudonymous live outcomes and costs, with an audit and separate child rights.
// test-reason: Private birth, game outcomes and owner authorization cross the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { serving } from "./wickerfold-world.js";

it("pages private worlds under the town owner's inspection rights", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "owner-worlds-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(import.meta.dirname, "../../../packages/simulator/test/fixtures/orchard");
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const sql = async (text: string) =>
      (await database.psqlQuery(fixture.tools, fixture.environment, text)).trim();
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (world, call) => {
      const post = poster(world.origin);
      const owner = world.owner.credential;
      const inspect = (fields: object, credential = owner) =>
        post(
          "/v1/runtime/private-worlds/inspect",
          { version: 1, ...world.scope, limit: 1, ...fields },
          credential,
        );
      const page = async (fields: object = {}) => {
        const reply = await inspect(fields);
        const body = (await reply.json()) as Record<string, any>;
        expect(reply.status, JSON.stringify(body)).toBe(200);
        return body;
      };
      expect((await inspect({}, world.player.credential)).status).toBe(403);
      expect((await inspect({ limit: 101 })).status).toBe(400);
      const { token } = (await call("play_start")).value;
      const scope = await guestScope(world.origin, token);
      const other = await guestScope(world.origin, (await call("play_start")).value.token);
      const first = await page();
      expect(first.worlds[0].scope).toEqual(other);
      const prior = await page({ cursor: first.nextCursor });
      expect(prior.nextCursor).toBeNull();
      const playerPseudonym = prior.worlds[0].playerPseudonym;
      expect(playerPseudonym).toMatch(/^[a-z]+( [a-z]+){3}$/);
      expect(first.worlds[0].playerPseudonym).not.toBe(playerPseudonym);
      expect(prior.worlds[0].status).toBe("playing");
      for (const exit of ["east", "east", "south", "west", "west", "south", "east", "east"]) {
        expect((await call("play_act", { token, action: { kind: "go", exit } })).error).toBe(false);
      }
      await sql(`INSERT INTO clockgrove.feature_model_calls
        (tenant_id,world_id,timeline_id,space_id,call_id,delivery_position,trace_id,evidence)
        SELECT tenant_id,world_id,timeline_id,space_id,'call-'||n,n,repeat('a',32),
          jsonb_build_object('feature','decision','requestSha256',repeat('b',64),'attempts','[]'::jsonb,
          'costMicrousd',CASE WHEN n=1 THEN 42 END)
        FROM (SELECT * FROM clockgrove.timeline_partitions WHERE world_id='${scope.worldId}' LIMIT 1) p,
          generate_series(1,2) n`);
      const startedAtMs = Number(
        await sql(
          `SELECT floor(extract(epoch FROM created_at)*1000) FROM clockgrove.worlds WHERE world_id='${scope.worldId}'`,
        ),
      );
      const result = await page();
      const { lastPlayedAtMs } = result.worlds[0];
      expect(lastPlayedAtMs).toBeGreaterThan(prior.worlds[0].lastPlayedAtMs);
      const cost = { knownCostMicrousd: 42, unknownCalls: 1 };
      expect(result).toEqual({
        worlds: [{ scope, startedAtMs, lastPlayedAtMs, status: "won", playerPseudonym, cost }],
        nextCursor: { lastPlayedAtMs, worldId: scope.worldId },
      });
      const child = result.worlds[0].scope;
      const costs = () =>
        post(
          "/v1/runtime/model-costs/query",
          { version: 1, ...child, groupBy: "world", fromMs: 0, toMs: Date.now() + 1000 },
          owner,
        );
      const journal = () => post("/v1/runtime/journal", { schemaVersion: 1, ...child }, owner);
      expect(await (await costs()).json()).toMatchObject({ total: cost });
      expect((await journal()).status).toBe(200);
      const revoke = (id: string) =>
        sql(`UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-inspect')
        WHERE world_id='${id}' AND principal_id='${world.owner.principalId}'`);
      await revoke(child.worldId);
      expect((await costs()).status).toBe(403);
      expect((await journal()).status).toBe(403);
      expect(await page()).toEqual(result);
      await revoke(world.scope.worldId);
      expect((await inspect({})).status).toBe(403);
      expect(
        await sql(`SELECT string_agg(decision,',' ORDER BY access_id) FROM clockgrove.inspector_accesses
        WHERE world_id='${world.scope.worldId}' AND subject='agent-runs' AND entry_id='private-worlds'`),
      ).toBe("deny,allow,allow,allow,allow,deny");
    });
  });
});
