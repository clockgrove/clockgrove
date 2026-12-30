// test-tier: 1
// test-seconds: 15
// test-claim: At the limit a keeper can replace a world with everyone's consent or release it for expiry.
//   Expiry clears owner storage, alarms, keyed answers and unused passes, preserving another world’s pass.
//   The local Worker expires idle guests' worlds and startup refuses a retired media desk key.
// test-reason: Guest identities and confirmations cross MCP, the Worker and real PostgreSQL admission and deletion.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { runLocalWorld } from "../local/world.js";
import { stableRuntimeRouteName } from "../src/routing.js";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, playground } from "./guest-shared-world.js";

it("refuses the retired media desk signing key before starting a local world", async () => {
  vi.stubEnv("MEDIA_DESK_SIGNING_JWK", "unused-desk-key");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await expect(
    runLocalWorld(
      { pack: playground, port: 0, sessionMs: 60_000 },
      () => expect.unreachable(),
      Promise.resolve(),
      "",
    ),
  ).rejects.toThrow("Remove MEDIA_DESK_SIGNING_JWK before starting a local world");
});

it("starts afresh with friends' consent and gives the place back to the keeper", async () => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture, state } = await start("town", true, undefined, {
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
  const sleep = { token, key: "old-act", action: { kind: "sleep", minutes: 5 } };
  expect((await call("play_act", sleep)).value.outcome.status).toBe("committed");
  expect(await timeOf(privateWorldId)).not.toBe(beginning);
  expect((await call("play_start", { ...restart, confirmation: stale })).value.error).toBe(
    "change-refused",
  );
  const friend = (await call("play_join", { invitation: first.invitation })).value.token;
  const pass = (await call("make_pass", { token: friend })).value.pass;
  expect(pass).toBeTruthy();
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
  // A private message creates a fiber without the visitor.say decision of public talk.
  await sql(`BEGIN;
    CREATE TEMP TABLE speaker ON COMMIT DROP AS
      SELECT m.tenant_id,m.world_id,m.timeline_id,p.partition_id,m.space_id,m.principal_id,m.persona_id
        FROM clockgrove.world_memberships m JOIN clockgrove.timeline_partitions p
          USING (tenant_id,world_id,timeline_id,space_id)
        JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
        WHERE m.world_id='${privateWorldId}' AND m.principal_id<>k.person_id
          AND m.principal_id LIKE 'guest:%' LIMIT 1;
    INSERT INTO clockgrove.artifact_data_keys
      (tenant_id,world_id,privacy_class,key_version,kek_id,wrapped_key)
      SELECT tenant_id,world_id,'conversation',1,'fixture',decode(repeat('01',61),'hex') FROM speaker
      ON CONFLICT DO NOTHING;
    INSERT INTO clockgrove.artifact_references
      (tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,
       inline_content,byte_length,privacy_class,retention_class,encryption,data_key_version)
      SELECT tenant_id,world_id,timeline_id,partition_id,space_id,'input',
        'sha256:'||encode(sha256(decode(repeat('01',32),'hex')),'hex'),'application/json',
        decode(repeat('01',32),'hex'),32,'conversation','durable','aes-256-gcm-v1',1 FROM speaker;
    INSERT INTO clockgrove.conversation_participants(tenant_id,session_id,principal_id,persona_id)
      SELECT tenant_id,'session',principal_id,persona_id FROM speaker;
    INSERT INTO clockgrove.conversation_sessions
      (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
      SELECT tenant_id,'session',world_id,timeline_id,partition_id,space_id,'actor','cognitive' FROM speaker;
    INSERT INTO clockgrove.conversation_turn_fibers
      (tenant_id,session_id,message_id,world_id,timeline_id,actor_id,principal_id,persona_id,input_artifact_id)
      SELECT tenant_id,'session','message',world_id,timeline_id,'actor',principal_id,persona_id,'input' FROM speaker;
    COMMIT;`);
  expect((await call("play_start", yes)).value.error).toBe("change-refused");
  const retry = {
    ...restart,
    confirmation: (await call("play_start", restart)).value.confirmation,
  };
  expect((await call("play_start", retry)).value.status).toBe("waiting");
  const renewed = (await call("play_start", vote)).value;
  expect(
    (await call("play_start", { ...vote, confirmation: renewed.confirmation })).value.status,
  ).toBe("agreed");
  const fresh = (await call("play_start", retry)).value;
  expect(fresh.time.moves).toBe("play");
  expect(fresh.world.worldId).not.toBe(privateWorldId);
  expect(await timeOf(fresh.world.worldId)).toBe(beginning);
  expect(fresh.look.people).toEqual([]);
  expect((await call("play_join", { invitation: first.invitation })).value.error).toBe(
    "not-invited",
  );
  expect((await call("play_start", { ...retry, token: friend })).value.error).toBe(
    "change-refused",
  );
  expect((await call("play_start", retry)).value.world).toEqual(fresh.world);
  const otherPass = (await call("make_pass", { token: fresh.token })).value.pass;
  expect(otherPass).toBeTruthy();
  const [directory] = await readdir(state);
  using db = new DatabaseSync(join(state, directory!, "games.sqlite"));
  const [installation] = await readdir(join(state, "visitors"));
  db.prepare("ATTACH DATABASE ? AS visitors").run(
    join(state, "visitors", installation!, "visitors.sqlite"),
  );
  const retained = () =>
    db
      .prepare(`SELECT
    (SELECT count(*) FROM visitors.guest_actions WHERE key='old-act' AND answer IS NOT NULL) AS answers,
    (SELECT count(*) FROM guest_passes) AS passes`)
      .get();
  const routes = await sql(`SELECT json_agg(ARRAY[tenant_id,world_id,timeline_id,space_id])
    FROM clockgrove.timeline_partitions WHERE world_id='${privateWorldId}'`);
  const spaces = JSON.parse(routes) as string[][];
  const names = await Promise.all(spaces.map((ids) => stableRuntimeRouteName("space", ids)));
  const owners = () => Promise.all(names.map((name) => fixture!.spaceStorage(name)));
  expect((await owners()).some((owner) => owner.keys > 0)).toBe(true);
  expect(retained()).toEqual({ answers: 1, passes: 2 });
  // A placement made before the upgrade has no corresponding seat history.
  const seat = "00000000-0000-4000-8000-000000000001";
  const [tenant, world, timeline, space] = spaces[0]!;
  await sql(`INSERT INTO clockgrove.owner_placements
    (tenant_id,world_id,timeline_id,kind,subject_id,route_name,seat,moved_at)
    VALUES ('${tenant}','${world}','${timeline}','space','${space}','${names[0]}','${seat}',now())
    ON CONFLICT (tenant_id,route_name) DO UPDATE SET seat=excluded.seat,moved_at=now();
    DELETE FROM clockgrove_birth.expired_owners WHERE seat='${seat}'`);
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("1");
  expect(
    await sql(`SELECT count(*) FROM clockgrove_birth.expired_owners
    WHERE ready AND seat='${seat}' AND kind='space' AND tenant_id='${tenant}'
      AND route_ids=ARRAY['${world}','${timeline}','${space}']`),
  ).toBe("1");
  const pending = () => sql("SELECT count(*) FROM clockgrove_birth.expired_owners WHERE ready");
  expect(Number(await pending())).toBeGreaterThanOrEqual(names.length);
  await fixture!.scheduled();
  expect(await pending()).toBe("0");
  expect(
    await sql("SELECT count(*) FROM clockgrove.worlds WHERE world_id='" + privateWorldId + "'"),
  ).toBe("0");
  expect(await owners()).toEqual(names.map(() => ({ keys: 0, alarm: null })));
  expect(retained()).toEqual({ answers: 0, passes: 1 });
  expect((await call("use_pass", { pass })).value.error).toBe("pass-refused");
  expect((await call("use_pass", { pass: otherPass })).error).toBe(false);
  const recovered = (await call("play_start", retry)).value;
  expect(recovered.world).toEqual(fresh.world);
  expect(recovered.invitation).toBeTruthy();
  expect(recovered.invitation).not.toBe(fresh.invitation);
  const release = { ...give, token: fresh.token, privateWorldId: fresh.world.worldId };
  const warning = (await call("play_start", release)).value;
  expect(warning.question).toContain("Everyone loses access");
  expect((await call("play_start", { token: fresh.token })).value.reason).toContain(
    `You keep ${fresh.world.worldId}.`,
  );
  expect(
    (await call("play_start", { ...release, confirmation: warning.confirmation })).value.status,
  ).toBe("given-up");
  expect((await call("play_start", retry)).value.error).toBe("change-refused");
  const next = await call("play_start", { token: fresh.token });
  expect(next.error).toBe(false);
  expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("1");
  expect(
    await sql(
      `SELECT count(*) FROM clockgrove.worlds WHERE world_id IN ('${privateWorldId}','${fresh.world.worldId}')`,
    ),
  ).toBe("0");

  const idle = next.value.world.worldId;
  const idlePass = (await call("make_pass", { token: next.value.token })).value.pass;
  expect(idlePass).toBeTruthy();
  const remaining = () => sql(`SELECT count(*) FROM clockgrove.worlds WHERE world_id='${idle}'`);
  // Age the immutable decisions too. An allowed act later than played_at renews the world.
  const age = (days: number) =>
    sql(`SET session_replication_role = replica;
      UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '${days} days' WHERE world_id = '${idle}';
      UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '${days} days' WHERE world_id = '${idle}'`);
  await age(13);
  await fixture!.scheduled();
  expect(await remaining()).toBe("1");
  expect(retained()).toEqual({ answers: 0, passes: 1 });
  await age(15);
  await fixture!.scheduled();
  expect(await remaining()).toBe("0");
  expect(await pending()).toBe("0");
  expect(retained()).toEqual({ answers: 0, passes: 0 });
  expect((await call("use_pass", { pass: idlePass })).value.error).toBe("pass-refused");
});
