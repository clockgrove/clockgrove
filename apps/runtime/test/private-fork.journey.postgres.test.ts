// test-tier: 1
// test-seconds: 8
// test-claim: Friends and brought objects block copies. Inspection leaves expiry due. Undoing the original act before the first branch write leaves the copy playable, with its own undo boundary and no referee allowance.
// test-reason: The fork pins a PostgreSQL snapshot and each timeline restores its own rows.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { passFile, standInMedia } from "./player-media-stand-in.js";
import { visitorFixture } from "./visitor-fixture.js";
import { playCopy, settleVisitorRules, visitorFork } from "./visitor-fork-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

async function privateWorld(fixture: DatabaseFixture) {
  const world = await visitorFixture(fixture, "bringing");
  const {
    target: { tenantId, worldId },
    sql,
  } = world;
  await sql(`INSERT INTO clockgrove_birth.world_start_rules(tenant_id,worlds_per_person) VALUES ('${tenantId}',1);
 INSERT INTO clockgrove_birth.kept_worlds(tenant_id,world_id,person_id,guest)
 VALUES ('${tenantId}','${worldId}','reader',true)`);
  const fork = await visitorFork(fixture, world);
  await world.submit("join");
  return { ...world, fork };
}

it("refuses a joined friend and a brought photo separately", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { fork, sql, submit, identity, authorization, target, route } =
      await privateWorld(fixture);
    const photo = await passFile(
      standInMedia(() => "A lantern."),
      (run) => withClient(fixture.environment, run),
      { ...target, spaceId: route.spaceId },
      authorization,
      "photo",
      "words",
      Buffer.from("lantern"),
    );
    expect(
      (await submit("bring", { item: photo }, null, identity, "visitor.bring")).value.status,
    ).toBe("committed");
    await expect(fork("carried")).rejects.toMatchObject({ code: "fork_player_brought" });
    await expect(fork("carried")).rejects.toMatchObject({ code: "fork_player_brought" });
    expect(await sql("SELECT count(*) FROM clockgrove.timelines WHERE kind='branch'")).toBe("0");
  });
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { fork, sql, submit, target } = await privateWorld(fixture);
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',ARRAY['member'],ARRAY['runtime:world-command','runtime:world-observe'],privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    expect(
      (
        await submit("alice-join", undefined, null, {
          principalId: decodeOpaqueId("alice", "PrincipalId"),
          worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
          personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
        })
      ).value.status,
    ).toBe("committed");
    await expect(fork("shared")).rejects.toMatchObject({ code: "fork_player_joined" });
    expect(await sql("SELECT count(*) FROM clockgrove.timelines WHERE kind='branch'")).toBe("0");
  });
});

it("expires the original on schedule after opening a copy", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, fork } = await privateWorld(fixture);
    await sql(`BEGIN;
 SET LOCAL session_replication_role=replica;
 UPDATE clockgrove.authority_decisions SET decided_at='2000-01-01';
 UPDATE clockgrove_birth.kept_worlds SET played_at='2000-01-01';
 COMMIT`);
    await fork("inspect");
    expect(await sql("SELECT count(*) FROM clockgrove.fork_manifests")).toBe("1");
    expect(await sql("SELECT clockgrove.expire_idle_worlds(1)")).toBe("1");
    expect(await sql("SELECT count(*) FROM clockgrove.timelines")).toBe("0");
  });
});

it("undoes live before materialization and unwinds only the copy's acts", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture);
    const { target, sql, identity, submit } = world;
    const { tenantId, worldId, timelineId: live } = target;
    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest)
  VALUES ('${tenantId}','${worldId}','reader',false)`);
    const fork = await visitorFork(fixture, world);
    const objectId = "beacon.hammer";
    const undo = (key: string, timelineId: typeof live) =>
      submit(key, { action: { kind: "undo" } }, null, identity, "visitor.commons", timelineId);
    await submit("join");
    const picked = await submit("pick", { kind: "pickup", objectId }, 0n);
    expect(picked.value).toMatchObject({ inventory: [objectId] });
    const cut = picked.events[0]!.partitionSequence;
    await settleVisitorRules(fixture, world, cut);
    const { branchTimelineId } = await fork("copy");
    expect((await undo("undo-live", live)).value).toMatchObject({ undone: { acts: 1 } });
    const timelineId = await playCopy(fixture, world, branchTimelineId);
    // The town's allowance pays for the live world's words, and a copy has none.
    await sql(`INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd)
      VALUES ('${tenantId}','${worldId}',true,10)
      ON CONFLICT (tenant_id,world_id) DO UPDATE SET enabled=true,limit_microusd=10`);
    const ask = (line: string) =>
      sql(`WITH context AS MATERIALIZED (
          SELECT set_config('app.tenant_id','${tenantId}',true),
            set_config('app.principal_id','${identity.principalId}',true),
            set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true)
        ), place AS MATERIALIZED (
          SELECT h.* FROM context, clockgrove.timeline_partitions h
          WHERE h.timeline_id='${line}' AND h.partition_id='${world.route.partitionId}'
        ) SELECT clockgrove.reserve_referee_model_call_result(tenant_id,world_id,timeline_id,
          partition_id,space_id,'${identity.worldMembershipId}','${identity.personaId}',1) FROM place`);
    expect(await ask(live)).toBe("admitted");
    expect(await ask(timelineId)).toBe("referee-off");
    const revision = async (line: string) =>
      BigInt(
        await sql(`SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${line}'`),
      );
    const drop = async (key: string) =>
      submit(
        key,
        { kind: "drop", objectId },
        await revision(timelineId),
        identity,
        undefined,
        timelineId,
      );
    expect((await drop("branch-drop")).value).toMatchObject({ inventory: [] });
    expect(
      (
        await submit(
          "branch-walk",
          "north",
          await revision(timelineId),
          identity,
          undefined,
          timelineId,
        )
      ).value,
    ).toMatchObject({ visitorSpaceId: "beacon.gallery" });
    for (const key of ["undo-walk", "undo-drop"])
      expect((await undo(key, timelineId)).value).toMatchObject({ undone: { acts: 1 } });
    expect((await undo("at-cut", timelineId)).value).toMatchObject({
      refusal: { code: "nothing-to-undo" },
    });
    // The branch owns only the events after the cut. Both raw records
    // include their taken-back acts and must pass full verification.
    await sql(`UPDATE clockgrove.journal_chains SET attempted_on=NULL WHERE world_id='${worldId}'`);
    // Losing the first connection after its claim must leave the other
    // timeline available. An expired claim can be retried by the next sweep.
    const abandoned = await sql("SELECT clockgrove.claim_journal_audit()");
    expect(
      await sql(
        "SELECT damaged_world IS NULL FROM clockgrove.audit_next_journal(clockgrove.claim_journal_audit())",
      ),
    ).toBe("t");
    expect(await sql("SELECT clockgrove.claim_journal_audit() IS NULL")).toBe("t");
    await sql(
      `UPDATE clockgrove.journal_chains SET retry_at='-infinity' WHERE audit_token='${abandoned}'`,
    );

    expect(
      await sql(
        "SELECT damaged_world IS NULL FROM clockgrove.audit_next_journal(clockgrove.claim_journal_audit())",
      ),
    ).toBe("t");
    expect(
      await sql(`SELECT count(DISTINCT timeline_id) FROM clockgrove.journal_chains
      WHERE world_id='${worldId}' AND checked_sequence>0 AND checked_sequence=head_sequence`),
    ).toBe("2");
    expect((await drop("drop-again")).value).toMatchObject({
      inventory: [],
      visitorSpaceId: "beacon.hall",
    });
    expect(
      (await submit("pick-again", { kind: "pickup", objectId }, await revision(live))).value,
    ).toMatchObject({
      inventory: [objectId],
    });
  });
});

it("waits for an idle inherited voter on return to a saved point", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture);
    const { sql, submit, target, identity } = world;
    const fork = await visitorFork(fixture, world);
    await submit("join");
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',ARRAY['member'],ARRAY['runtime:world-command','runtime:world-observe'],privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    expect(
      (
        await submit("alice-join", undefined, null, {
          principalId: decodeOpaqueId("alice", "PrincipalId"),
          worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
          personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
        })
      ).value.status,
    ).toBe("committed");
    await sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['world-member'] WHERE principal_id='alice'",
    );
    await settleVisitorRules(
      fixture,
      world,
      BigInt(await sql("SELECT max(partition_sequence) FROM clockgrove.events")),
    );
    const copy = await fork("ballot");
    const timelineId = await playCopy(fixture, world, copy.branchTimelineId);
    const act = (kind: "undo-save" | "undo-return") =>
      submit(kind, { action: { kind } }, null, identity, "visitor.commons", timelineId);
    expect((await act("undo-save")).value).toMatchObject({ saved: true });
    expect((await act("undo-return")).value).toMatchObject({
      refusal: { code: "agreement-needed" },
    });
  });
});
