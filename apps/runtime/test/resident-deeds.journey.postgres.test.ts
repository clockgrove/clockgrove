// test-tier: 0
// test-seconds: 13
// test-claim: Residents answer recognized calls and share attributed testimony unless they promised discretion.

import { advanceDueWork } from "@clockgrove/application";
import { DEFAULT_RELATIONSHIP_POLICY, reviseRelationship } from "@clockgrove/kernel";
import { PostgreSqlDueWorkReader, PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  type FixtureSource,
  type Json,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";

const keeper = "beacon.master";
const pilot = "beacon.pilot";
const objectId = "beacon.hammer";
const take = { kind: "pickup", objectId };

function configure(mode: string) {
  return async ({ manifest, resources }: FixtureSource) => {
    const read = (path: string) => decodeResource(resources[path]!, path) as Json;
    const put = async (path: string, value: object) => {
      const bytes = encodeResource(value);
      resources[path] = bytes;
      [...manifest.policies, ...manifest.archetypes].find((e) => e.path === path).sha256 =
        await sha256Hex(bytes);
    };
    const behavior = read("policies/behavior.json");
    behavior.policy.ownership = {
      schemaVersion: 1,
      open: ["beacon.hall"],
      belongings: [{ objectId, owner: { kind: "character", objectId: keeper } }],
    };
    await put("policies/behavior.json", behavior);
    await put("archetypes/pilot.json", {
      ...read("archetypes/pilot.json"),
      traits: read("archetypes/keeper.json").traits,
    });
    manifest.expectedSeedProjectionHash =
      "73078b1e3189ce931b7373100c98692390684cbac10c2ae19859dc220a8bbe97";
    const perception = read("policies/perception.json");
    perception.policy.modalities.push({ modality: "sound", range: 20000 });
    if (mode !== "unknown") perception.knownSounds = { [pilot]: [keeper] };
    await put("policies/perception.json", perception);
    const path = "policies/deeds.json";
    manifest.policies.push({ id: "beacon.deeds", path, version: 1 });
    await put(path, {
      type: "clockgrove.deed-policy",
      schemaVersion: 1,
      encounters: ["fetch", "forgive", mode === "tell" ? "tell" : "warn"],
      regard: { took: { fear: 6667, trust: -6667, fadesOverMs: null } },
    });
  };
}

// The keeper has a pre-existing friendship. Only the keeper witnessed the theft.
async function friendship(
  sql: (query: string) => Promise<string>,
  scope: { worldId: string; timelineId: string },
) {
  const policy = DEFAULT_RELATIONSHIP_POLICY;
  const edge = reviseRelationship(
    [],
    {
      kind: "presence",
      fromActorId: keeper,
      toActorId: pilot,
      simulationTime: 0,
      perceptionId: "perception:friend",
      sourceEventId: "event:friend",
      sources: [
        { kind: "event", id: "event:friend", revision: 1 },
        { kind: "perception", id: "perception:friend", revision: 1 },
      ],
    },
    "trust",
    {
      ...policy,
      evidence: { ...policy.evidence, presence: { ...policy.evidence.presence, trust: 8000 } },
    },
    scope,
  )!;
  await sql(`WITH friend AS (
 INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
 SELECT tenant_id,world_id,timeline_id,actor_id,actor_sequence+1,'${edge.eventId}','RelationshipRevised',1,0,'private_cognition','${JSON.stringify(edge.payload)}','${edge.payloadHash}',principal_id,command_id,authority_decision_id
 FROM clockgrove.cognitive_events WHERE actor_id='${keeper}' ORDER BY actor_sequence DESC LIMIT 1 RETURNING *)
 INSERT INTO clockgrove.actor_relationships (tenant_id,world_id,timeline_id,actor_id,relationship_id,to_actor_id,relationship_type,revision,revision_event_id,magnitude,payload,principal_id)
 SELECT tenant_id,world_id,timeline_id,actor_id,payload->>'relationshipId','${pilot}','trust',1,event_id,8000,payload,principal_id FROM friend`);
}

it.each(["tell", "warn", "quiet", "unknown", "continued"])(
  "answers a call and respects private knowledge (%s)",
  async (mode) => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { submit, sql, target, route, provisioned, visitors } = await visitorFixture(
        fixture,
        "sight",
        undefined,
        true,
        configure(mode),
      );
      await submit("join");
      if (mode === "quiet")
        expect(
          (
            await submit(
              "ask",
              { characterId: keeper, action: { kind: "quiet" } },
              0n,
              undefined,
              "visitor.ask",
            )
          ).value,
        ).toMatchObject({ answer: { outcome: "done" } });
      expect((await submit("take", take, 0n)).value).toMatchObject({ status: "committed" });
      const account = () =>
        sql(
          `SELECT payload->'deed'->>'source',payload->'deed'->>'tellerId',payload->'deed'->'doer'->>'personId' FROM clockgrove.actor_beliefs WHERE actor_id='${pilot}' AND payload->'proposition'->>'relation'='took'`,
        );
      expect(await account()).toBe("");
      await friendship(sql, target);
      if (mode === "continued") {
        const { partition, authorization } = provisioned;
        // Both routines fall due together. One input per chunk leaves the second to resume.
        const advanced = await withClient(fixture.environment, (client) =>
          advanceDueWork(
            {
              ...partition,
              through: 100_000n,
              budget: { maxInputs: 1, maxEvents: 256 },
              maxCommands: 3,
            },
            {
              journal: new PostgreSqlWorldCommandJournal(client),
              dueWork: new PostgreSqlDueWorkReader(client),
              behavior: provisioned.behavior,
              visitors,
              perception: new PostgreSqlCommandOwner(client).behaviorPorts(authorization, {
                ...target,
                spaceId: route.spaceId,
              }).perception,
            },
          ),
        );
        expect(advanced.status).toBe("advanced");
        const last = advanced.commands.at(-1)!;
        expect(last.commandId).toMatch(/^trusted:continue:/);
        expect(last.value).toMatchObject({ status: "committed", complete: true });
        expect(
          await sql(
            `WITH chunk AS (
               SELECT event_type, event_id, row_number() OVER (ORDER BY partition_sequence) - 1 AS idx
               FROM clockgrove.events WHERE command_id='${last.commandId}'
             )
             SELECT string_agg(event_type,',' ORDER BY idx) FROM chunk
             WHERE event_id = '${last.commandId}:event:' || idx
               AND event_type IN ('character.called','character.arrived','social.told')`,
          ),
        ).toBe("character.called,character.arrived,social.told");
        expect(
          await sql(
            "SELECT count(*) FROM clockgrove.partition_states WHERE continuation_command_id IS NOT NULL",
          ),
        ).toBe("0");
        return;
      }
      const result = await submit("drop", { kind: "drop", objectId }, 1n);
      if (result.value.status !== "committed") throw new Error("Drop refused");
      expect(result.events.map((e) => e.type)).toEqual(["visitor.mobility"]);
      const responses = () =>
        sql(
          `SELECT string_agg(event_type,',' ORDER BY partition_sequence) FROM clockgrove.events WHERE event_type IN ('character.called','character.arrived','social.told')`,
        );
      const arrival = "character.called,character.arrived";
      const expected =
        mode === "unknown"
          ? "character.called"
          : mode === "quiet"
            ? arrival
            : `${arrival},social.told`;
      expect(await responses()).toBe(expected);
      expect(await account()).toBe(
        mode === "unknown" || mode === "quiet" ? "" : "told|beacon.master|reader-persona",
      );
      const again = await submit("again", take, BigInt(result.value.revision));
      expect(again.value).toMatchObject({ status: "committed" });
      // Dropping it before the keeper was a return. Forgiveness ends the warning
      // and the call for help, but the keeper can still tell of the kindness.
      expect(await responses()).toBe(mode === "tell" ? `${expected},social.told` : expected);
      expect(
        await sql(
          `SELECT payload->'deed'->>'tellerId' FROM clockgrove.actor_beliefs WHERE actor_id='${pilot}' AND payload->'proposition'->>'relation'='returned'`,
        ),
      ).toBe(mode === "tell" ? keeper : "");
      await expectHistoryReplayInert({
        sql,
        scope: { ...target, ...route },
        withSqlClient: (read) => withClient(fixture.environment, read),
      });
    });
  },
);
