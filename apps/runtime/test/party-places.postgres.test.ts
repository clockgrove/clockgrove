// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: One party crosses or returns intact with a joint load, eligible followers and private instructions.
import { randomUUID } from "node:crypto";
import {
  broughtObjectId,
  decodeCanonicalNode,
  type VisitorBody,
  withoutBeliefs,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { placeOwners } from "./places-fixture.js";
import { visitorFixture, visitorSource } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const person = (name: string) => ({
  principalId: decodeOpaqueId(name, "PrincipalId"),
  worldMembershipId: decodeOpaqueId(`${name}-member`, "WorldMembershipId"),
  personaId: decodeOpaqueId(`${name}-persona`, "WorldPersonaId"),
});
const [ada, bo, cal, dee, eve] = [
  person("reader"),
  person("bo"),
  person("cal"),
  person("dee"),
  person("eve"),
];

it("returns or admits a party with its load and private instructions", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, target, provisioned } = await visitorFixture(
      fixture,
      "bearing",
      undefined,
      false,
      async (source) => {
        const places = await visitorSource("places");
        const path = "policies/behavior.json";
        source.resources[path] = places.resources[path]!;
        const behavior = (item: { path: string }) => item.path === path;
        Object.assign(
          source.manifest.policies.find(behavior),
          places.manifest.policies.find(behavior),
        );
      },
    );
    for (const { principalId, worldMembershipId, personaId } of [bo, cal, dee, eve])
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${principalId}');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'${principalId}','${worldMembershipId}','${personaId}',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const act = async (key: string, by: typeof ada, input?: string | object, type?: string) => {
      const revision = BigInt(
        await sql(
          "SELECT revision FROM clockgrove.partition_states WHERE document::text LIKE '%beacon.below%'",
        ),
      );
      const answer = await submit(key, input, input === undefined ? null : revision, by, type);
      expect(answer.value, key).not.toHaveProperty("refusal");
      return answer.events;
    };
    const stand = (key: string, by: typeof ada, instruction: object) =>
      act(key, by, { instruction }, "visitor.stand");
    await sql(`INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,'beacon.store',principal_id,membership_id||'-above',persona_id||'-above',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id IN ('reader','bo','cal','eve')`);
    for (const by of [ada, bo, cal, dee, eve]) await act(`${by.principalId}-here`, by);
    const item = randomUUID();
    await sql(`INSERT INTO clockgrove.media_desk_items (tenant_id,world_id,item_id,principal_id,kind,state,words)
      SELECT tenant_id,world_id,'${item}','eve','photo','words','A boat' FROM clockgrove.worlds`);
    await act("photo", eve, { item }, "visitor.bring");
    const follow = { kind: "follow", personaId: bo.personaId };
    await stand("walk", ada, follow);
    await stand("with-photo", eve, follow);
    await stand("blocked", dee, follow);
    const load = { objectId: "beacon.chest" };
    await act(
      "ask",
      bo,
      { action: { kind: "lift", personId: cal.personaId, ...load } },
      "visitor.commons",
    );
    await act(
      "agree",
      cal,
      { action: { kind: "accept", personId: bo.personaId, help: "lift", ...load } },
      "visitor.commons",
    );
    await act("carry", bo, "north");
    const wait = { kind: "wait", perception: "sound" };
    await stand("listen", cal, wait);
    await stand("stay-close", bo, { kind: "follow", personaId: dee.personaId });
    const bodies = async () => {
      const rows = JSON.parse(
        await sql(
          "SELECT json_agg(value) FROM clockgrove.partition_state_rows WHERE collection='visitor'",
        ),
      );
      const present: VisitorBody[] = rows
        .map((node: never) => decodeCanonicalNode(node))
        .filter((one: VisitorBody) => one.spaceId);
      return Object.fromEntries(present.map((one) => [one.principalId, one]));
    };
    const at = async (room: string) => {
      const present = await bodies();
      expect(Object.keys(present).sort()).toEqual(["bo", "cal", "dee", "eve", "reader"]);
      for (const key of ["reader", "bo", "cal"]) expect(present[key]?.spaceId).toBe(room);
      expect(present.eve?.spaceId).toBe("beacon.gallery");
      const [photo] = JSON.parse(
        await sql(
          `SELECT json_agg(value) FROM clockgrove.partition_state_rows WHERE collection='thing' AND row_key='${broughtObjectId(item)}'`,
        ),
      );
      expect(decodeCanonicalNode(photo)).toMatchObject({ spaceId: "beacon.gallery" });
      expect(present.dee?.spaceId).toBe("beacon.gallery");
      expect(present.cal?.standing).toMatchObject({ instruction: wait });
      const [thing] = JSON.parse(
        await sql(
          "SELECT json_agg(value) FROM clockgrove.partition_state_rows WHERE collection='thing' AND row_key='beacon.chest'",
        ),
      );
      expect(decodeCanonicalNode(thing)).toMatchObject({ spaceId: room });
      const [document] = JSON.parse(
        await sql(
          `SELECT json_agg(document) FROM clockgrove.partition_states WHERE document::text LIKE '%beacon.${room === "beacon.tower" ? "above" : "below"}%'`,
        ),
      );
      const suffix = room === "beacon.tower" ? "-above" : "";
      expect(decodeCanonicalNode(document)).toMatchObject({
        header: {
          state: {
            lifts: [
              {
                ...load,
                up: true,
                bearers: [
                  { personaId: "bo-persona" + suffix },
                  { personaId: "cal-persona" + suffix },
                ],
              },
            ],
          },
        },
      });
      return present;
    };
    await withClient(fixture.environment, async (client) => {
      const { messages, answer, deliver, records, replay } = placeOwners(client, provisioned, sql);
      const receipt = await act("try-up", cal, "up");
      const left = receipt.find((event) => event.type === "place.departed")!;
      const envelope = decodeCanonicalNode(
        (withoutBeliefs(left).payload as { kernelEvent: never }).kernelEvent,
      );
      expect(envelope).not.toHaveProperty("payload.cargo.companions");
      expect(envelope).not.toHaveProperty("payload.cargo.visitor");
      expect(receipt.filter((event) => event.type === "VisitorTransition")).toHaveLength(1);
      const [out] = await messages("try-up");
      const revoke = (value: string) =>
        sql(
          `UPDATE clockgrove.world_memberships SET revoked_at=${value} WHERE space_id='beacon.store' AND principal_id='bo'`,
        );
      await revoke("now()");
      await answer(out!.scope, out!.message);
      await deliver();
      const back = await at("beacon.gallery");
      expect(back.reader?.standing).toMatchObject({ instruction: follow });
      expect(back.bo?.standing).toMatchObject({
        instruction: { kind: "follow", personaId: dee.personaId },
      });
      await revoke("NULL");
      await act("again", cal, "up");
      await deliver();
      const there = await at("beacon.tower");
      expect(there.reader?.standing).toMatchObject({
        instruction: { ...follow, personaId: "bo-persona-above" },
      });
      expect(there.bo?.standing).toMatchObject({
        ended: "You cannot continue that instruction here.",
      });
      expect(
        await sql("SELECT count(*) FROM clockgrove.events WHERE event_type='place.arrived'"),
      ).toBe("1");
      for (const [mismatches] of await replay(await records())) expect(mismatches).toEqual([]);
    });
  });
}, 60_000);
