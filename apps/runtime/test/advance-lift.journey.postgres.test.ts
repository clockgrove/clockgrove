// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Only the named player can use an offline helper’s lift agreement, once and under current roles.
//   Recovery of the missed lifts respects the keeper’s installed senses.
import { verifyPartitionReplay } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlArtifactStore, type PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { catchUpDeath, perceptionReplayPorts } from "../src/perceptions.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("raises a joint load once on the agreed player’s request", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    // Leave the perception cursor behind the commands until the death recovery pass.
    const world = await visitorFixture(fixture, "bearing", undefined, false, async (source) => {
      const recording = await buildVisitorWorldSource(true);
      const path = "policies/perception.json";
      source.manifest.policies.push(
        recording.manifest.policies.find((entry: { path: string }) => entry.path === path),
      );
      source.resources[path] = recording.resources[path]!;
      source.manifest.facts = [
        { subject: "beacon.keeper-kind", fact: "senses", status: "confirmed", value: ["hearing"] },
      ];
    });
    const { sql, submit, identity, target, route, authorization } = world;
    const bo = {
      principalId: decodeOpaqueId("bo", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
    };
    const twin = {
      principalId: decodeOpaqueId("twin", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("twin-member", "WorldMembershipId"),
      personaId: bo.personaId,
    };
    for (const player of [bo, twin])
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${player.principalId}');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'${player.principalId}','${player.worldMembershipId}','${player.personaId}',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    await submit("join");
    await submit("bo-here", undefined, null, bo);
    const objectId = "beacon.chest";
    const instruction = { kind: "lift", personaId: bo.personaId, objectId };
    const unknown = await submit(
      "unknown",
      { instruction: { ...instruction, objectId: "missing" } },
      null,
      identity,
      "visitor.stand",
    );
    expect(unknown.value.status).toBe("refused");
    const ask = { kind: "lift", objectId, personId: identity.personaId };
    const act = async (key: string, player: typeof bo, action: object) => {
      const revision = BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const result = await submit(key, { action }, revision, player, "visitor.commons");
      expect(result.outcome).toBe("committed");
      expect(result.value).toMatchObject({ eventCount: result.events.length });
      return result.events.map((event) => event.type);
    };
    const release = { kind: "let-go" };
    const count = async () =>
      Number(await sql("SELECT count(*) FROM clockgrove.events WHERE event_type='lift.raised'"));
    expect(
      (await submit("manual-agreement", { instruction }, null, identity, "visitor.stand")).outcome,
    ).toBe("committed");
    await sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['member','handsOff'] WHERE principal_id='reader'",
    );
    await act("pending", bo, ask);
    expect(await count()).toBe(0);
    await sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['member'] WHERE principal_id='reader'",
    );
    const manual = await submit(
      "manual",
      {
        action: {
          kind: "accept",
          personId: bo.personaId,
          help: "lift",
          objectId,
        },
      },
      BigInt(await sql("SELECT revision FROM clockgrove.partition_states")),
      identity,
      "visitor.commons",
    );
    expect(manual.outcome).toBe("committed");
    expect(manual.value).toMatchObject({ eventCount: 2 });
    expect(manual.events.map((event) => event.type)).toEqual([
      "lift.answered",
      "lift.raised",
      "visitor.standing",
    ]);
    expect(await count()).toBe(1);
    await act("put-down", bo, release);
    await act("after-manual", bo, ask);
    expect(await count()).toBe(1);
    await act("withdraw", bo, release);
    expect((await submit("agree", { instruction }, null, identity, "visitor.stand")).outcome).toBe(
      "committed",
    );
    await submit("twin-here", undefined, null, twin);
    await act("wrong", twin, ask);
    expect(await count()).toBe(1);
    await act("cancel", twin, release);
    await sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['member','handsOff'] WHERE principal_id='reader'",
    );
    await act("denied", bo, ask);
    expect(await count()).toBe(1);
    await act("cancel-again", bo, release);
    await sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['member'] WHERE principal_id='reader'",
    );
    expect(await act("together", bo, ask)).toEqual(["lift.asked"]);
    expect(
      JSON.parse(
        await sql(
          "SELECT json_agg(json_build_array(event_type, principal_id, causation_id, payload->>'ended') ORDER BY partition_sequence) FROM clockgrove.events WHERE command_id='together'",
        ),
      ),
    ).toEqual([
      ["lift.asked", "bo", null, null],
      ["lift.answered", "reader", "agree:event:0", null],
      ["lift.raised", "reader", "agree:event:0", null],
      ["visitor.standing", "reader", "agree:event:0", "You lifted it together."],
    ]);
    expect(await act("lower", bo, release)).toEqual(["lift.set-down"]);
    await act("another", bo, ask);
    expect(await count()).toBe(2);
    await withClient(fixture.environment, async (client: PostgreSqlClient) => {
      const verifier = {
        ...authorization,
        principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
      };
      const through = BigInt(await sql("SELECT max(partition_sequence) FROM clockgrove.events"));
      await catchUpDeath(client, new PostgreSqlArtifactStore(client))(
        verifier,
        { ...target, ...route },
        through,
      );
      expect(
        JSON.parse(
          await sql(`SELECT json_agg(json_build_array(payload->>'modality', payload->>'detailLevel', payload->'perceived'->'actorIds'))
        FROM clockgrove.cognitive_events WHERE actor_id='beacon.master' AND payload->>'sourceEventType'='lift.raised'`),
        ),
      ).toEqual([
        ["sound", "reduced", null],
        ["sound", "reduced", null],
      ]);
      const replay = await verifyPartitionReplay(
        verifier,
        { ...target, ...route },
        "exact",
        perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), verifier),
      );
      expect(replay.mismatches).toEqual([]);
    });
  });
});
