// test-tier: 0
// test-seconds: 10
// test-claim: Whoever bears a thing with others goes through a way only as their own membership's roles
//   allow, as they are when one of them leads, on today's journal and on a place's memory; and a visitor
//   who shares a bearer's persona elsewhere is not led along, nor told a photo's words shown where they went
import { randomUUID } from "node:crypto";
import { broughtObjectId } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  broughtMediaWords,
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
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
  const world = await visitorFixture(fixture, "bearing");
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
    const roles = (list: string) =>
      sql(`UPDATE clockgrove.world_memberships SET roles=ARRAY[${list}] WHERE principal_id='bo'`);
    for (const by of [ada, bo, twin]) await act(by);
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
