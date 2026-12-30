// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Visitors follow, search and wait under current membership, with replayable causes and pack interruptions.
//  An arrival that ends a wait and is dealt a hand tells the newcomer of neither.
import { executeWorldCommand, verifyPartitionReplay } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { visitorFixture } from "./visitor-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  withClient,
} from "./world-fixture.js";

function clock(
  fixture: DatabaseFixture,
  { provisioned, visitors }: Awaited<ReturnType<typeof visitorFixture>>,
) {
  return async (key: string, targetTime: bigint) => {
    const command = advanceCommand(provisioned.world, key, targetTime, null);
    const result = await withClient(fixture.environment, (client) =>
      executeWorldCommand(commandRequest(provisioned, command), {
        journal: new PostgreSqlWorldCommandJournal(client),
        behavior: { ...provisioned.behavior, visitorPolicyFor: async () => visitors.policy },
      }),
    );
    expect(result.value).not.toHaveProperty("refusal");
    expect(result.outcome).toBe("committed");
    expect(
      result.events.some(
        (event) => event.type === "VisitorSpeech" || event.type === "visitor.standing",
      ),
    ).toBe(false);
  };
}

it("follows, searches and waits only while allowed, and records what roused the player", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "bearing");
    const { sql, submit, identity, target, route, authorization } = world;
    const bo = {
      principalId: decodeOpaqueId("bo", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
    };
    const twin = {
      principalId: decodeOpaqueId("twin", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("twin-member", "WorldMembershipId"),
      personaId: identity.personaId,
    };
    for (const player of [bo, twin])
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${player.principalId}');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'${player.principalId}','${player.worldMembershipId}','${player.personaId}',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const stand = async (key: string, instruction: object) => {
      expect((await submit(key, { instruction }, null, identity, "visitor.stand")).outcome).toBe(
        "committed",
      );
    };
    const start = BigInt(await sql("SELECT simulation_time FROM clockgrove.partition_states"));
    const advance = (key: string, elapsed: bigint) => clock(fixture, world)(key, start + elapsed);
    const facts = async () =>
      JSON.parse(
        await sql(
          `SELECT json_agg(json_build_array(event_type,principal_id,causation_id,payload->>'spaceId',payload->>'ended') ORDER BY partition_sequence) FROM clockgrove.events WHERE causation_id IN ('watch:event:0','walk:event:0','search:event:0','rest:event:0','again:event:0')`,
        ),
      );
    await submit("join");
    await stand("watch", { kind: "wait", perception: "arrival" });
    const arrival = await submit("twin-here", undefined, null, twin);
    expect(arrival.events.map((event) => event.type)).toEqual(["VisitorTransition"]);
    expect(
      JSON.parse(
        await sql(
          "SELECT result->'events' FROM clockgrove.command_receipts WHERE command_id='twin-here'",
        ),
      ),
    ).toMatchObject([{ type: "VisitorTransition" }]);
    expect(await facts()).toEqual([
      ["visitor.standing", "reader", "watch:event:0", null, "Someone arrived."],
    ]);
    await submit("bo-here", undefined, null, bo);
    const follow = { kind: "follow", personaId: bo.personaId };
    await withClient(fixture.environment, async (client) => {
      const place = new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n });
      expect(
        (
          await submit(
            "walk",
            { instruction: follow },
            null,
            identity,
            "visitor.stand",
            undefined,
            place,
          )
        ).outcome,
      ).toBe("committed");
      await submit("up", "north", null, bo, undefined, undefined, place);
    });
    await submit("down", "south", null, bo);
    expect((await facts()).slice(1)).toEqual([
      ["VisitorTransition", "reader", "walk:event:0", "beacon.gallery", null],
      ["VisitorTransition", "reader", "walk:event:0", "beacon.hall", null],
    ]);
    await stand("search", { kind: "task", task: "listen" });
    await advance("first", 1000n);
    await advance("second", 2000n);
    expect((await facts()).slice(3)).toEqual(
      Array(2).fill(["VisitorSpeech", "reader", "search:event:0", "beacon.hall", null]),
    );
    await stand("rest", { kind: "until", time: String(start + 4000n) });
    await advance("early", 3000n);
    expect(await facts()).toHaveLength(5);
    await advance("due", 4000n);
    expect((await facts()).at(-1)).toEqual([
      "visitor.standing",
      "reader",
      "rest:event:0",
      null,
      "The time you waited for has come.",
    ]);
    const revision = BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
    expect(
      (await submit("take", { kind: "pickup", objectId: "beacon.hammer" }, revision)).outcome,
    ).toBe("committed");
    await stand("carry", follow);
    await sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['member','indoors'] WHERE principal_id='reader'",
    );
    await submit("outside", "north", null, bo);
    expect(
      (
        await sql(
          "SELECT payload->>'ended' FROM clockgrove.events WHERE causation_id='carry:event:0'",
        )
      ).trim(),
    ).toBe("You cannot do that now.");
    await submit("inside", "south", null, bo);
    await sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['member'] WHERE principal_id='reader'",
    );
    await stand("again", follow);
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='reader'",
    );
    await submit("higher", "north", null, bo);
    expect((await facts()).slice(6)).toEqual([
      ["visitor.standing", "reader", "again:event:0", null, "You can no longer act here."],
    ]);
    await withClient(fixture.environment, async (client: PostgreSqlClient) => {
      const verifier = {
        ...authorization,
        principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
      };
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

it("ends before the next search on a pack's rousing event", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "standing");
    const { submit, sql, identity } = world;
    await submit("join");
    await submit(
      "watch",
      { instruction: { kind: "task", task: "touch" } },
      null,
      identity,
      "visitor.stand",
    );
    await clock(fixture, world)(
      "tick",
      BigInt(await sql("SELECT simulation_time FROM clockgrove.partition_states")) + 1000n,
    );
    expect(
      (
        await sql(
          "SELECT payload->>'ended' FROM clockgrove.events WHERE causation_id='watch:event:0'",
        )
      ).trim(),
    ).toBe("The hour strikes.");
  });
});

it("keeps both a wait it ended and the hand it dealt out of an arrival's receipt", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture);
    const { sql, submit, identity, target, route, authorization, visitors } = world;
    const pieces = ["moth", "lamp", "tide", "gull"].map((id) => ({ id, name: id }));
    const holdings = [{ id: "hand", stream: "weather", pieces, deal: 2, outside: "count" }];
    Object.assign(visitors, { policy: { ...visitors.policy, holdings } });
    const bo = {
      principalId: decodeOpaqueId("bo", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','bo');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'bo','bo-member','bo-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    await submit("join");
    const wait = { instruction: { kind: "wait", perception: "arrival" } };
    await submit("watch", wait, null, identity, "visitor.stand");
    const arrival = await submit("bo-here", undefined, null, bo);
    expect(arrival.events.map(({ type }) => type)).toEqual(["VisitorTransition"]);
    const written = `FROM clockgrove.events WHERE event_id LIKE 'bo-here:%'`;
    expect(
      JSON.parse(
        await sql(
          `SELECT json_agg(json_build_array(event_type,privacy_class) ORDER BY partition_sequence) ${written}`,
        ),
      ),
    ).toEqual([
      ["VisitorTransition", "public_scene"],
      ["visitor.standing", "public_scene"],
      ["visitor.holding", "operator_evidence"],
    ]);
    expect(
      JSON.parse(
        await sql(
          "SELECT result->'events' FROM clockgrove.command_receipts WHERE command_id='bo-here'",
        ),
      ),
    ).toMatchObject([{ type: "VisitorTransition" }]);
    await withClient(fixture.environment, async (client: PostgreSqlClient) => {
      const verifier = {
        ...authorization,
        principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
      };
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
