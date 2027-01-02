// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A shove leaves bodies unchanged and only the resident and a seeing witness know who did it.
import { verifyPartitionReplay } from "@clockgrove/application";
import { PostgreSqlArtifactStore } from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { decodeStored, storedState } from "./stored-state.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("records a shove only for those who perceived it", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, identity, authorization, target, route } = await visitorFixture(
      fixture,
      "sight",
      undefined,
      true,
      async (source) => {
        // The recording world seats all three residents together in the gallery.
        Object.assign(source, await buildVisitorWorldSource(true, false, true));
        const { resources, manifest } = source;
        const path = "policies/perception.json";
        const perception = decodeResource(resources[path]!, path) as Json;
        perception.policy.access = [{ observerId: "beacon.lamp", effect: "deny" }];
        resources[path] = encodeResource(perception);
        manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
          resources[path],
        );
        const deeds = "policies/deeds.json";
        resources[deeds] = encodeResource({
          type: "clockgrove.deed-policy",
          schemaVersion: 1,
          encounters: ["guard"],
        });
        manifest.policies.push({
          id: "beacon.deeds",
          version: 1,
          path: deeds,
          sha256: await sha256Hex(resources[deeds]),
        });
      },
    );
    const entities = async () =>
      decodeStored(
        JSON.parse(await sql(`SELECT ${storedState()} FROM clockgrove.partition_states`)),
      ).state.entities;
    const shove = (key: string, characterId: string) =>
      submit(key, { characterId }, null, undefined, "visitor.shove");
    await submit("join");
    expect((await shove("away", "beacon.master")).value).toMatchObject({ status: "refused" });
    await submit("north", "north");
    expect((await shove("thing", "beacon.chest")).value).toMatchObject({ status: "refused" });
    const before = await entities();
    const result = await shove("shove", "beacon.master");
    expect(result.value).toMatchObject({ status: "committed", eventCount: 1 });
    expect(result.events).toMatchObject([
      {
        type: "visitor.use",
        payload: {
          use: "shove",
          targetId: "beacon.master",
          deed: { kind: "shoved", ownerId: "beacon.master" },
        },
      },
    ]);
    expect(await entities()).toEqual(before);
    await withClient(fixture.environment, async (client) => {
      const replay = await verifyPartitionReplay(
        authorization,
        { ...target, ...route },
        "exact",
        perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), authorization),
      );
      expect(replay.mismatches).toEqual([]);
    });
    expect(
      JSON.parse(
        await sql(
          `SELECT json_agg(json_build_array(actor_id,payload->'deed'->>'ownerId',payload->'deed'->'doer'->>'personId') ORDER BY actor_id) FROM clockgrove.actor_beliefs WHERE payload->'proposition'->>'relation'='shoved'`,
        ),
      ),
    ).toEqual([
      ["beacon.master", "beacon.master", identity.personaId],
      ["beacon.pilot", "beacon.master", identity.personaId],
    ]);
  });
});
