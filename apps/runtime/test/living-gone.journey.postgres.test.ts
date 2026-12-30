// test-tier: 1
// test-seconds: 15
// test-claim: A guest whose private world no longer exists is told so on both doors, and no one else is told anything of it.
// test-reason: Real expiry removes worlds and identities that signed guest tokens still name.
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

it("tells a player that their private world is gone", async () => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture, world } = await start("town", true, undefined, {
    policy: { livingOnly: true, privateGuests: true },
  });
  const sql = (query: string) => adminSql(fixture!.environment, query);
  await sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2");
  const post = poster(world.origin);
  const play = async (args = {}) => (await call("play_start", { entry: "one", ...args })).value;
  const look = async (token: string, scope: object) => {
    const answer = await post("/v1/runtime/visitors/look", { version: 1, ...scope }, token);
    return [answer.status, await answer.json()];
  };
  const gone = {
    error: "world-gone",
    reason: "This world is gone and cannot be brought back. Start a new one without this token.",
  };
  const lost = await play();
  const kept = await play({ token: lost.token });
  const only = await play();
  const mint = async (named: object) => {
    const stranger = (await call("play_join")).value.token;
    const answer = await post("/v1/private-games/guest", { world: named }, stranger);
    return ((await answer.json()) as { token: string }).token;
  };
  const { tenantId, ...untenanted } = kept.world;
  const stranger = await mint(untenanted);
  expect(await guestScope(world.origin, stranger)).toEqual(kept.world);
  expect(JSON.parse(atob(stranger.split(".")[1]!)).world.tenantId).toBe(tenantId);
  const refused = await look(stranger, kept.world);
  expect(refused[0]).toBe(403);
  await sql(`UPDATE clockgrove_birth.kept_worlds SET surrendered = true
    WHERE world_id IN ('${lost.world.worldId}', '${only.world.worldId}')`);
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("2");
  // One of them lost their identity with their last world; the other plays on elsewhere.
  for (const { token, world: scope } of [lost, only]) {
    expect(await look(token, scope)).toEqual([410, gone]);
    for (const [name, args] of [
      ["play_look", {}],
      ["play_act", { action: { kind: "say", text: "Hello?" } }],
      ["play_join", {}],
    ] as const) {
      const { error, value } = await call(name, { token, ...args });
      expect([error, value], name).toEqual([
        true,
        expect.objectContaining({ status: 410, ...gone }),
      ]);
    }
  }
  const [head, body, signature] = only.token.split(".");
  const forged = `${head}.${body}.${signature!.split("").reverse().join("")}`;
  expect(await look(forged, only.world)).toMatchObject([401, { error: "authentication_refused" }]);
  expect(await look(stranger, kept.world)).toEqual(refused);
  expect((await call("play_look", { token: kept.token })).error).toBe(false);
  expect((await play()).world.worldId).toBeTruthy();
});
