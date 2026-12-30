// test-tier: 1
// test-seconds: 8.6
// test-claim: A town owner pages pseudonymous live outcomes and costs, with an audit and separate child rights.
// test-reason: Private birth, game outcomes and owner authorization cross the Worker and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("pages private worlds under the town owner's inspection rights", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("town", true, undefined, {
    time: "play",
    policy: {
      games: [
        {
          id: "race",
          name: "Race",
          about: "Find the gallery.",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          endings: [
            {
              id: "home",
              name: "Home",
              how: "Reach the gallery.",
              says: "Home again.",
              when: { is: "player-in", space: "beacon.gallery" },
              result: "win",
              world: "stops",
            },
            {
              id: "late",
              name: "Late",
              how: "Five minutes pass.",
              says: "Too late.",
              when: { is: "elapsed", ms: 300000 },
              result: "loss",
              world: "stops",
            },
          ],
        },
      ],
    },
  });
  const sql = truthOf(fixture as never);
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
  const anonymous = await fetch(world.origin + "/v1/runtime/private-worlds/inspect", {
    method: "POST",
    body: JSON.stringify({ ...world.scope, principalId: "forged-player" }),
  });
  expect(anonymous.status).toBe(401);
  const malformed = await fetch(world.origin + "/v1/runtime/private-worlds/inspect", {
    method: "POST",
    headers: { authorization: "Bearer " + owner },
    body: "{invalid-secret",
  });
  expect(malformed.status).toBe(400);
  const outcomes = async (where: string) =>
    JSON.parse(
      await sql(
        "SELECT json_agg(o ORDER BY outcome_id) FROM clockgrove.inspection_outcomes o WHERE " +
          where,
      ),
    );
  const town = world.scope.worldId;
  expect(await outcomes("operation='private-worlds/inspect'")).toMatchObject([
    { principal_id: world.player.principalId, world_id: town, status: 403, allowed: false },
    { principal_id: world.owner.principalId, world_id: town, status: 400, allowed: false },
    { principal_id: null, world_id: town, status: 401, allowed: false },
    { principal_id: world.owner.principalId, world_id: null, status: 400, allowed: false },
  ]);
  const { token, world: scope } = (await call("start_world", { entry: "one" })).value;
  const { token: second, world: other } = (await call("start_world", { entry: "one" })).value;
  expect(await call("shared_sleep", { token: second, minutes: 5, key: "nap" })).toMatchObject({
    error: false,
  });
  const first = await page();
  expect(first.worlds[0].status).toBe("ended");
  expect(first.worlds[0].scope).toEqual(other);
  const prior = await page({ cursor: first.nextCursor });
  expect(prior.nextCursor).toBeNull();
  const playerPseudonym = prior.worlds[0].playerPseudonym;
  expect(playerPseudonym).toMatch(/^[a-z]+( [a-z]+){3}$/);
  expect(first.worlds[0].playerPseudonym).not.toBe(playerPseudonym);
  expect(prior.worlds[0].status).toBe("playing");
  expect(await call("shared_go", { token, exit: "north", key: "step" })).toMatchObject({
    error: false,
  });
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
  expect(await outcomes("operation='private-worlds/inspect' AND allowed")).toMatchObject([
    { listed_world_ids: [other.worldId], page: { limit: 1 } },
    {
      listed_world_ids: [child.worldId],
      page: { limit: 1, lastPlayedAtMs: first.nextCursor.lastPlayedAtMs },
    },
    {
      listed_world_ids: [child.worldId],
      principal_id: world.owner.principalId,
      accessed_at: expect.any(String),
    },
  ]);
  // A town player with no membership in this private world is a stranger there.
  expect(
    (await post("/v1/runtime/journal", { schemaVersion: 1, ...child }, world.player.credential))
      .status,
  ).toBe(403);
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
  await sql(
    `UPDATE clockgrove_birth.kept_worlds SET surrendered=true WHERE world_id='${child.worldId}'`,
  );
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("1");
  expect(
    await sql(`SELECT count(*) FROM clockgrove.worlds WHERE world_id='${child.worldId}'`),
  ).toBe("0");
  const retained = await outcomes(`world_id='${child.worldId}'`);
  const who = world.owner.principalId;
  expect(retained).toMatchObject([
    { operation: "journal", principal_id: world.player.principalId, allowed: false, status: 403 },
    {
      operation: "model-costs/query",
      principal_id: who,
      allowed: true,
      page: { groupBy: "world", fromMs: 0 },
    },
    { operation: "journal", principal_id: who, allowed: true, page: { head: expect.any(String) } },
    { operation: "model-costs/query", principal_id: who, allowed: false },
    { operation: "journal", principal_id: who, allowed: false },
  ]);
  const stored = JSON.stringify(await outcomes("true"));
  for (const secret of [
    playerPseudonym,
    "forged-player",
    "invalid-secret",
    owner,
    token,
    "beacon.gallery",
    "knownCostMicrousd",
  ])
    expect(stored).not.toContain(secret);
});
