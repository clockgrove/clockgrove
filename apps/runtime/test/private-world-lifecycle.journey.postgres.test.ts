// test-tier: 1
// test-seconds: 40
// test-claim: At the limit a keeper can replace a world with everyone's consent or release it for expiry.
// test-reason: Guest identities and confirmations cross MCP, the Worker and real PostgreSQL admission and deletion.
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

it("starts afresh with friends' consent and gives the place back to the keeper", async () => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("town", true, undefined, {
    time: "either",
    policy: { maximumPlayers: 2 },
  });
  const sql = (query: string) => adminSql(fixture!.environment, query);
  await sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=1");
  const first = (await call("play_start", { time: "play" })).value;
  const {
    token,
    world: { worldId: privateWorldId },
  } = first;
  const timeOf = (id: string) =>
    sql(`SELECT min(simulation_time) FROM clockgrove.partition_states WHERE world_id='${id}'`);
  const beginning = await timeOf(privateWorldId);
  const restart = { token, operation: "restart", privateWorldId };
  const stale = (await call("play_start", restart)).value.confirmation;
  const sleep = { token, action: { kind: "sleep", minutes: 5 } };
  expect((await call("play_act", sleep)).value.outcome.status).toBe("committed");
  expect(await timeOf(privateWorldId)).not.toBe(beginning);
  expect((await call("play_start", { ...restart, confirmation: stale })).value.error).toBe(
    "change-refused",
  );
  const friend = (await call("play_join", { invitation: first.invitation })).value.token;
  const give = { ...restart, operation: "give-up" };
  expect((await call("play_start", { ...give, token: friend })).value.error).toBe("change-refused");
  const question = (await call("play_start", restart)).value;
  expect(question.question).toContain("Everyone loses all progress");
  const yes = { ...restart, confirmation: question.confirmation };
  expect((await call("play_start", yes)).value.status).toBe("waiting");
  const limit = (await call("play_start", { token })).value;
  expect(limit.error).toBe("world-limit-reached");
  expect(limit.reason).toContain(`You keep ${privateWorldId}. You can give up a world`);
  const vote = { ...restart, token: friend };
  expect((await call("play_start", { ...vote, confirmation: yes.confirmation })).value.error).toBe(
    "change-refused",
  );
  const asked = (await call("play_start", vote)).value;
  expect(
    (await call("play_start", { ...vote, confirmation: asked.confirmation })).value.status,
  ).toBe("agreed");
  const fresh = (await call("play_start", yes)).value;
  expect(fresh.time.moves).toBe("play");
  expect(fresh.world.worldId).not.toBe(privateWorldId);
  expect(await timeOf(fresh.world.worldId)).toBe(beginning);
  expect(fresh.look.people).toEqual([]);
  expect((await call("play_join", { invitation: first.invitation })).value.error).toBe(
    "not-invited",
  );
  const release = { ...give, token: fresh.token, privateWorldId: fresh.world.worldId };
  const warning = (await call("play_start", release)).value;
  expect(warning.question).toContain("Everyone loses access");
  expect((await call("play_start", { token: fresh.token })).value.reason).toContain(
    `You keep ${fresh.world.worldId}.`,
  );
  expect(
    (await call("play_start", { ...release, confirmation: warning.confirmation })).value.status,
  ).toBe("given-up");
  expect((await call("play_start", { token: fresh.token })).error).toBe(false);
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("2");
  expect(
    await sql(
      `SELECT count(*) FROM clockgrove.worlds WHERE world_id IN ('${privateWorldId}','${fresh.world.worldId}')`,
    ),
  ).toBe("0");
});
