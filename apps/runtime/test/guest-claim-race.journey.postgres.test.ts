// test-tier: 1
// test-seconds: 20
// test-claim: One account wins a shared pass, old guest access ends, the account’s own rights apply, and nobody gets a second person.
// test-reason: Real MCP connections race for durable PostgreSQL membership and keep playing on the original connections.
import { expect, it, onTestFinished } from "vitest";
import { member } from "./account-tools.js";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, poster } from "./guest-shared-world.js";

const signedIn = { reason: "This person now plays signed in." };
const joined = {
  error: "already-joined",
  reason: "This account has already joined this world as a player.",
};

it("lets only one crew member board the spaceship with a guest pass", async () => {
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("ship", true, undefined, {
    policy: {
      opening: "The ship has lost its pilot.",
      games: [
        {
          id: "pilot",
          name: "Pilot",
          about: "Dock the ship.",
          players: { min: 1, max: 1, guests: false, roles: ["world-member"] },
          start: { on: "players" },
          endings: [
            {
              id: "dock",
              name: "Dock",
              how: "Reach the airlock.",
              says: "Docked.",
              when: { is: "player-in", space: "beacon.gallery" },
              result: "win",
            },
          ],
        },
      ],
    },
  });
  const sql = (statement: string) => adminSql(fixture!.environment, statement);
  const post = poster(world.origin);
  expect(
    (
      await post(
        "/v1/runtime/private-worlds/rule",
        { version: 1, ...world.scope, worldsPerPerson: 1, guestLimit: 1, guestIdleDays: 1 },
        world.owner.credential,
      )
    ).status,
  ).toBe(200);
  const { token, personaId } = (await call("play_join", { name: "Jet" })).value;
  const action = { kind: "game-start", game: "pilot" };
  expect((await call("play_act", { token, action })).value.outcome.code).toBe("not-allowed");
  const issue = async () => ({ pass: (await call("make_pass", { token })).value.pass });
  const second = (await call("use_pass", await issue())).value.token;
  const words = await issue();
  expect((await call("play_join")).value.error).toBe("world-full");
  const accounts = await Promise.all([
    member(world.origin, world.player.credential),
    member(world.origin, world.owner.credential),
  ]);
  expect(await accounts[1]!("use_pass", words)).toMatchObject({ error: "pass-refused" });
  await sql(
    "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='principal-player'",
  );
  expect(await accounts[0]!("use_pass", words)).toMatchObject({ error: "pass-refused" });
  await sql(
    "UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE principal_id='principal-player'",
  );
  expect((await call("play_look", { token })).error).toBe(false);
  // Give the second signed-in identity an ordinary crew membership for the race.
  await sql(
    "UPDATE clockgrove.world_memberships SET roles=ARRAY['world-member'] WHERE principal_id='principal-runtime'",
  );
  const results = await Promise.all(accounts.map((account) => account("use_pass", words)));
  expect(results.filter((result) => result.personaId === personaId)).toHaveLength(1);
  const index = results.findIndex((result) => result.personaId === personaId);
  expect(results[1 - index]).toMatchObject(signedIn);
  const winner = accounts[index]!;
  const destination = { token: results[index]!.token };
  expect(await winner("use_pass", words)).toMatchObject({ personaId, ...destination });
  expect((await winner("play_act", { ...destination, action })).outcome.status).toBe("committed");
  for (const old of [token, second])
    expect((await call("play_look", { token: old })).value).toMatchObject(signedIn);
  expect((await call("use_pass", words)).value).toMatchObject(signedIn);
  const next = (await call("play_join")).value;
  expect(next.personaId).toBeDefined();
  const another = { pass: (await call("make_pass", { token: next.token })).value.pass };
  expect(await winner("use_pass", another)).toMatchObject(joined);
  const loser = accounts[1 - index]!;
  const left = await loser("play_join", { name: "Sky" });
  expect((await loser("play_leave", { token: left.token })).outcome.status).toBe("committed");
  expect(await loser("use_pass", another)).toMatchObject(joined);
  expect((await call("play_look", { token: next.token })).error).toBe(false);
  await sql(
    "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id IN ('principal-runtime','principal-player')",
  );
  expect((await winner("play_look", destination)).ok).toBe(false);
});
