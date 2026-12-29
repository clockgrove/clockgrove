// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A witness sees whose claimed room was forced, while a neighbor hears only the break.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import type { Json } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

it("attributes a forced latch to the room claimant only in sight", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql } = await visitorFixture(
      fixture,
      "sight",
      undefined,
      true,
      async (source) => {
        const { manifest, resources } = source;
        const put = (path: string, value: object) => putResource(source, "policies", path, value);
        const read = (path: string) => decodeResource(resources[path]!, path) as Json;
        const senses = read("policies/perception.json");
        senses.policy.modalities.push({ modality: "sound", range: 20000 });
        await put("policies/perception.json", senses);
        const visitors = read("policies/visitors.json");
        visitors.livingOnly = true;
        visitors.maximumPlayers = 2;
        for (const space of visitors.spaces) {
          space.exits =
            space.id === "beacon.store"
              ? []
              : space.exits.filter((exit: Json) => exit.to !== "beacon.store");
        }
        visitors.commons = {
          builderRoles: ["member"],
          residentRoles: ["member"],
          claimable: ["beacon.hall"],
          lots: ["beacon.store"],
          materials: [],
          recipes: [],
          settings: [],
          quorum: 2,
        };
        visitors.fastenings = [
          {
            id: "gate",
            kind: "lock",
            on: { spaceId: "beacon.hall", exit: "north" },
            withstands: 10,
          },
        ];
        await put("policies/visitors.json", visitors);
        const deeds = "policies/deeds.json";
        manifest.policies.push({ id: "beacon.deeds", path: deeds, version: 1 });
        await put(deeds, {
          type: "clockgrove.deed-policy",
          schemaVersion: 1,
          encounters: ["guard"],
        });
      },
    );
    await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) SELECT DISTINCT tenant_id,'neighbor' FROM clockgrove.world_memberships;
    INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    SELECT tenant_id,world_id,timeline_id,space_id,'neighbor','neighbor-member','neighbor-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const neighbor = {
      principalId: decodeOpaqueId("neighbor", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("neighbor-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("neighbor-persona", "WorldPersonaId"),
    };
    await submit("join");
    expect((await submit("arrive", undefined, null, neighbor)).value).toMatchObject({
      status: "committed",
    });
    const revision = async () =>
      BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
    expect(
      (
        await submit(
          "claim",
          { action: { kind: "claim" } },
          await revision(),
          neighbor,
          "visitor.commons",
        )
      ).value,
    ).toMatchObject({ status: "committed" });
    expect(
      (await submit("break", { target: "north" }, await revision(), undefined, "visitor.force"))
        .value,
    ).toMatchObject({ status: "committed", fastening: "forced" });
    expect(
      await sql(
        `SELECT actor_id,payload->'deed'->>'ownerId',payload->'deed'->'doer'->>'personId' FROM clockgrove.actor_beliefs WHERE payload->'proposition'->>'relation'='forced' ORDER BY actor_id`,
      ),
    ).toBe("beacon.master|neighbor-persona|reader-persona\nbeacon.pilot||");
  });
});
