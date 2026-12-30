// test-tier: 1
// test-seconds: 8
// test-claim: Friends and brought objects block copies. Inspection leaves expiry due. Undoing the original act before the first branch write leaves the copy playable, with its own undo boundary.
// test-reason: The fork pins a PostgreSQL snapshot and each timeline restores its own rows.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlBranchTimelines } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { passFile, standInMedia } from "./player-media-stand-in.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { visitorFork } from "./visitor-fork-fixture.js";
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
    const { target, route, sql, identity, submit, authorization } = world;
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
    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      for (let remaining = cut; remaining > 0n; remaining--) {
        const pass = await recordCommittedRuleFirings(
          client,
          artifacts,
          { scope: { ...target, ...route }, partitionSequence: cut },
          { submit: () => Promise.reject(new Error("unexpected rule command")) },
          false,
        );
        if (!pass.continue) break;
      }
    });
    const { branchTimelineId } = await fork("copy");
    expect((await undo("undo-live", live)).value).toMatchObject({ undone: { acts: 1 } });
    const timelineId = decodeOpaqueId(branchTimelineId, "TimelineId");
    const scope = { tenantId, worldId, timelineId, partitionId: route.partitionId };
    await withClient(fixture.environment, async (client) => {
      const branches = new PostgreSqlBranchTimelines(client, {
        artifacts: new PostgreSqlArtifactStore(client),
        decodeResource,
      });
      await branches.materialize(
        constructTrustedExecutionContext({
          version: 1,
          ...scope,
          spaceId: route.spaceId,
          ...identity,
          ...testPlayerCaller,
          roles: ["member"],
          grants: ["runtime:world-command"],
          privacyCeiling: authorization.privacyCeiling,
          correlationId: "play",
          requestId: "play",
          codeVersion: "test",
          protocolVersion: 1,
        }),
        scope,
      );
    });
    const drop = (key: string) =>
      submit(key, { kind: "drop", objectId }, null, identity, undefined, timelineId);
    expect((await drop("branch-drop")).value).toMatchObject({ inventory: [] });
    expect(
      (await submit("branch-walk", "north", null, identity, undefined, timelineId)).value,
    ).toMatchObject({ visitorSpaceId: "beacon.gallery" });
    for (const key of ["undo-walk", "undo-drop"])
      expect((await undo(key, timelineId)).value).toMatchObject({ undone: { acts: 1 } });
    expect((await undo("at-cut", timelineId)).value).toMatchObject({
      refusal: { code: "nothing-to-undo" },
    });
    expect((await drop("drop-again")).value).toMatchObject({
      inventory: [],
      visitorSpaceId: "beacon.hall",
    });
    expect((await submit("pick-again", { kind: "pickup", objectId })).value).toMatchObject({
      inventory: [objectId],
    });
  });
});
