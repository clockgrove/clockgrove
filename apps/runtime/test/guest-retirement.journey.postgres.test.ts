// test-tier: 1
// test-seconds: 15
// test-claim: Surrender and idle expiry remove the last town identity of guest players, preserving other worlds and account links.
// test-reason: Real guest admission and private play cross MCP, the Worker and PostgreSQL.
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

it("retires guests only with their last world and keeps account holders", async () => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("town", true, undefined, {
    policy: { livingOnly: true, maximumPlayers: 2 },
  });
  const sql = (query: string) => adminSql(fixture!.environment, query);
  await sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2");
  const play = async (args: Record<string, unknown> = {}) => (await call("play_start", args)).value;
  const keeper = (world: string) =>
    sql(`SELECT person_id FROM clockgrove_birth.kept_worlds WHERE world_id='${world}'`);
  const records = (id: string) =>
    sql(`SELECT
      (SELECT count(*) FROM clockgrove_management.principals WHERE principal_id='${id}'),
      (SELECT count(*) FROM clockgrove_management.identity_links WHERE principal_id='${id}'),
      (SELECT count(*) FROM clockgrove.tenant_principals WHERE principal_id='${id}'),
      EXISTS (SELECT FROM clockgrove.world_memberships WHERE principal_id='${id}'),
      EXISTS (SELECT FROM clockgrove_management.guest_places WHERE principal_id='${id}')`);
  const first = await play();
  const owner = await keeper(first.world.worldId);
  expect((await call("play_join", { invitation: first.invitation })).error).toBe(false);
  const friend = await sql(`SELECT DISTINCT principal_id FROM clockgrove.world_memberships
    WHERE world_id='${first.world.worldId}' AND principal_id LIKE 'guest:%' AND principal_id<>'${owner}'`);
  const other = await play({ token: first.token });
  expect(await keeper(other.world.worldId)).toBe(owner);
  const account = await keeper((await play()).world.worldId);
  await sql(`INSERT INTO clockgrove_management.identity_links (issuer,subject,external_identity_id,principal_id)
    VALUES ('https://accounts.example','player','linked-account','${account}')`);
  expect(await records(friend)).toBe("1|1|1|t|t");
  const give = { token: first.token, privateWorldId: first.world.worldId, operation: "give-up" };
  const { confirmation } = await play(give);
  expect((await play({ ...give, confirmation })).status).toBe("given-up");
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("1");
  expect(await records(friend)).toBe("0|0|0|f|f");
  expect(await records(owner)).toBe("1|1|1|t|t");
  await sql(`SET session_replication_role = replica;
    UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '15 days';
    UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '15 days'`);
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("2");
  expect(await records(owner)).toBe("0|0|0|f|f");
  expect(await records(account)).toBe("1|2|1|t|t");
});
