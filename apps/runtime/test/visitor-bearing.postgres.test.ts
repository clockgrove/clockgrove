// test-tier: 0
// test-seconds: 10
// test-claim: A lift goes up only while the roles of whoever still stands for each who agreed allow it;
//   whoever bears a thing with others goes through a way only as their own membership's roles
//   allow, as they are when one of them leads, on today's journal and on a place's memory; and a visitor
//   who shares a bearer's persona elsewhere is not led along, nor told a photo's words shown where they went
import { randomUUID } from "node:crypto";
import { broughtObjectId } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  broughtMediaWords,
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
} from "@clockgrove/persistence";
import { decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const person = (name: string, persona = name) => ({
  principalId: decodeOpaqueId(name, "PrincipalId"),
  worldMembershipId: decodeOpaqueId(`${name}-member`, "WorldMembershipId"),
  personaId: decodeOpaqueId(`${persona}-persona`, "WorldPersonaId"),
});
const [ada, bo, twin] = [person("reader"), person("bo"), person("twin", "bo")];
const chest = "beacon.chest";
const WORDS = "A pier in the rain.";

async function play(fixture: DatabaseFixture, journalOn?: (client: PostgreSqlClient) => object) {
  const world = await visitorFixture(fixture, "bearing", undefined, false, async (source) => {
    const path = "policies/visitors.json";
    const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
    await putResource(source, "policies", path, {
      ...policy,
      spaces: policy.spaces.map((room) =>
        room.id === "beacon.tower" ? { ...room, dark: true } : room,
      ),
    });
  });
  const { sql, submit, target, authorization } = world;
  for (const { principalId: name, personaId } of [bo, twin])
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${name}');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'${name}','${name}-member','${personaId}',roles,grants,privacy_ceiling,now()
        FROM clockgrove.world_memberships WHERE principal_id='reader'`);
  await withClient(fixture.environment, async (client: PostgreSqlClient) => {
    const journal = journalOn?.(client) as never;
    let acts = 0;
    const act = async (by: typeof ada, input?: string | object, type?: string) => {
      const revision = await sql("SELECT revision FROM clockgrove.partition_states");
      const expected = input === undefined ? null : BigInt(revision);
      const key = `act-${++acts}`;
      const answer = await submit(key, input, expected, by, type, undefined, journal);
      const { value } = answer;
      return value.status === "refused"
        ? value.refusal.code
        : answer.events.map((event) => event.type);
    };
    const commons = (by: typeof ada, action: object) => act(by, { action }, "visitor.commons");
    const roles = (list: string, { principalId } = bo) =>
      sql(
        `UPDATE clockgrove.world_memberships SET roles=ARRAY[${list}] WHERE principal_id='${principalId}'`,
      );
    for (const by of [ada, bo, twin]) await act(by);

    // Bo asks and leaves; whoever else has his persona is still there, and may not lift.
    await commons(bo, { kind: "lift", objectId: chest, personId: ada.personaId });
    await roles("'handsOff','member'", twin);
    expect(await act(bo, "north")).toContain("VisitorTransition");
    const agreed = { kind: "accept", personId: bo.personaId, help: "lift", objectId: chest };
    expect(await commons(ada, agreed)).toBe("not-ready");
    await roles("'member'", twin);
    expect(await commons(ada, agreed)).toEqual(["lift.answered", "lift.raised"]);
    expect(await commons(ada, { kind: "let-go" })).toEqual(["lift.set-down"]);
    await act(bo, "south");

    for (const exit of ["north", "up"]) await act(twin, exit);
    await commons(ada, { kind: "lift", objectId: chest, personId: bo.personaId });
    const yes = { kind: "accept", personId: ada.personaId, help: "lift", objectId: chest };
    expect(await commons(bo, yes)).toEqual(["lift.answered", "lift.raised"]);

    // The role Bo was given since keeps things indoors, whoever leads.
    await roles("'indoors','member'");
    expect(await act(ada, "north")).toBe("policy-denied");
    await roles("'member'");
    expect(await act(ada, "north")).toEqual(["lift.carried"]);

    const item = randomUUID();
    await sql(`INSERT INTO clockgrove.media_desk_items (tenant_id,world_id,item_id,principal_id,kind,state,words)
      SELECT tenant_id,world_id,'${item}','reader','photo','words','${WORDS}' FROM clockgrove.worlds`);
    await act(ada, { item }, "visitor.bring");
    await act(ada, { target: broughtObjectId(item) }, "visitor.play");
    const shown = (
      await sql("SELECT event_id FROM clockgrove.events WHERE event_type='visitor.media'")
    ).trim();
    const told = ({ principalId }: typeof ada) =>
      broughtMediaWords(client, { ...authorization, principalId }, target, shown);
    // Bo was led in; whoever else has his persona stayed up the tower.
    expect([await told(ada), await told(bo), await told(twin)]).toEqual([WORDS, WORDS, undefined]);

    expect(await act(ada, "up")).toEqual(["lift.carried"]);
    const owner = new PostgreSqlCommandOwner(client);
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: world.route.spaceId };
    for (const visitor of [ada, bo]) {
      const context = constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...visitor,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "map",
        requestId: "map",
        codeVersion: "test",
        protocolVersion: 1,
      });
      expect((await owner.visitorMap(scope, context)).places).toMatchObject([
        { spaceId: "beacon.hall" },
        {
          spaceId: "beacon.gallery",
          name: "Chart gallery",
          light: "daylight",
          exits: [{ name: "south" }, { name: "up", taken: true, to: "beacon.tower" }],
        },
        { spaceId: "beacon.tower", light: "dark" },
      ]);
      expect(await owner.look(scope, context)).toMatchObject({
        name: "Darkness",
        exits: [{ name: "down", destination: "Chart gallery", to: "beacon.gallery" }],
      });
      expect(
        await owner.visitorHint(scope, context, undefined, undefined, "beacon.gallery"),
      ).toMatchObject({ ok: true, hint: { exits: ["down"] } });
    }
  });
}

it("leads nobody a role of theirs keeps back, and nobody who is not there", async () => {
  await Promise.all([
    withDisposableDatabase((fixture: DatabaseFixture) => play(fixture)),
    withDisposableDatabase((fixture: DatabaseFixture) =>
      play(fixture, (client) => new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n })),
    ),
  ]);
});
