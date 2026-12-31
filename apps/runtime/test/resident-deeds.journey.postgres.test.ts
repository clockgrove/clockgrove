// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 13
// test-claim: Residents answer recognized calls and share attributed testimony unless they promised discretion.
import { advanceDueWork, decodeCanonicalNode, decodeForkRequest } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { DEFAULT_RELATIONSHIP_POLICY, reviseRelationship } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlDueWorkReader,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { previewSeedProjection } from "@clockgrove/simulator";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  type FixtureSource,
  type Json,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";

const keeper = "beacon.master";
const pilot = "beacon.pilot";
const mate = "beacon.mate";
const porter = "beacon.porter";
const objectId = "beacon.hammer";
const take = { kind: "pickup", objectId };

function configure(mode: string, withoutNeeds = false) {
  return async (source: FixtureSource) => {
    const { manifest, resources } = source;
    const read = (path: string) => decodeResource(resources[path]!, path) as Json;
    const put = async (path: string, value: object) => {
      const bytes = encodeResource(value);
      resources[path] = bytes;
      [...manifest.policies, ...manifest.archetypes, ...manifest.actors].find(
        (e) => e.path === path,
      ).sha256 = await sha256Hex(bytes);
    };
    const behavior = read("policies/behavior.json");
    behavior.policy.ownership = {
      schemaVersion: 1,
      open: ["beacon.hall"],
      belongings: [{ objectId, owner: { kind: "character", objectId: keeper } }],
    };
    await put("policies/behavior.json", behavior);
    if (withoutNeeds) {
      manifest.cognitiveSeeds = [];
      delete resources["cognition/memory.json"];
      await put("archetypes/keeper.json", { ...read("archetypes/keeper.json"), traits: [] });
    }
    await put("archetypes/pilot.json", {
      ...read("archetypes/pilot.json"),
      traits: read("archetypes/keeper.json").traits,
    });
    manifest.expectedSeedProjectionHash =
      "870b8a57a877379b8ea94c0540eb8666525cc29542dcd8e45a30c77853ab354f";
    const perception = read("policies/perception.json");
    perception.policy.modalities.push({ modality: "sound", range: 20000 });
    if (mode !== "unknown") perception.knownSounds = { [pilot]: [keeper] };
    if (mode === "rank") {
      const visitors = read("policies/visitors.json");
      visitors.entities.find((item: Json) => item.id === pilot).manner = { heeds: ["go"] };
      visitors.carrying = true;
      visitors.livingOnly = true;
      visitors.mobility.archetypes.push(
        { id: "beacon.keeper-kind", mobility: "world" },
        { id: "beacon.pilot-kind", mobility: "world" },
      );
      for (const id of [mate, porter]) {
        const path = "actors/" + id + ".json";
        manifest.actors.push({ id, path, version: 1 });
        await put(path, { ...read("actors/pilot.json"), id });
        visitors.entities.push({
          id,
          name: id,
          description: "A sailor.",
          manner: { heeds: ["hold"] },
        });
        perception.actors.push(id);
        perception.knownSounds[id] = [keeper];
      }
      await put("policies/visitors.json", visitors);
    }
    await put("policies/perception.json", perception);
    const path = "policies/deeds.json";
    manifest.policies.push({ id: "beacon.deeds", path, version: 1 });
    await put(path, {
      type: "clockgrove.deed-policy",
      schemaVersion: 1,
      encounters: ["fetch", "forgive", mode === "tell" ? "tell" : "warn"],
      regard: { took: { fear: 6667, trust: -6667, fadesOverMs: null } },
    });
    if (mode === "rank" || withoutNeeds) {
      const seed = await previewSeedProjection(source, { sha256: sha256Hex });
      if (!seed.ok) throw new Error(JSON.stringify(seed.error));
      manifest.expectedSeedProjectionHash = seed.value.actual;
    }
  };
}

// The keeper has a pre-existing friendship. Only the keeper witnessed the theft.
async function friendship(
  sql: (query: string) => Promise<string>,
  scope: { worldId: string; timelineId: string },
  fromActorId: string,
  toActorId: string,
  trust = 8000,
) {
  const policy = DEFAULT_RELATIONSHIP_POLICY;
  const edge = reviseRelationship(
    [],
    {
      kind: "presence",
      fromActorId,
      toActorId,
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
      // A first tie builds on what a stranger is trusted: from nothing, the friend's trust is `trust`.
      strangerTrust: 0,
      evidence: { ...policy.evidence, presence: { ...policy.evidence.presence, trust } },
    },
    scope,
  )!;
  await sql(`WITH friend AS (
 INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
 SELECT tenant_id,world_id,timeline_id,'${fromActorId}',(SELECT coalesce(max(actor_sequence),0)+1 FROM clockgrove.cognitive_events WHERE actor_id='${fromActorId}'),'${edge.eventId}','RelationshipRevised',1,0,'private_cognition','${JSON.stringify(edge.payload)}','${edge.payloadHash}',principal_id,command_id,authority_decision_id
 FROM clockgrove.cognitive_events WHERE actor_id='${keeper}' ORDER BY actor_sequence DESC LIMIT 1 RETURNING *)
 INSERT INTO clockgrove.actor_relationships (tenant_id,world_id,timeline_id,actor_id,relationship_id,to_actor_id,relationship_type,revision,revision_event_id,magnitude,payload,principal_id)
 SELECT tenant_id,world_id,timeline_id,actor_id,payload->>'relationshipId','${toActorId}','trust',1,event_id,${trust},payload,principal_id FROM friend`);
}

it.each([
  ...["tell", "warn", "quiet", "unknown", "continued"].map((mode) => ({
    mode,
    withoutNeeds: false,
  })),
  { mode: "tell", withoutNeeds: true },
  { mode: "warn", withoutNeeds: true },
])(
  "answers a call and respects private knowledge ($mode, without needs $withoutNeeds)",
  async ({ mode, withoutNeeds }) => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { submit, sql, target, route, provisioned, visitors } = await visitorFixture(
        fixture,
        "sight",
        undefined,
        true,
        configure(mode, withoutNeeds),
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
      await friendship(sql, target, keeper, pilot);
      await friendship(sql, target, pilot, keeper);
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

it("brings the free resident the caller trusts most and keeps them until forgiveness", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, target, route, provisioned, visitors, identity, authorization } =
      await visitorFixture(fixture, "sight", undefined, true, configure("rank"));
    let revision = 0n;
    async function play(key: string, input?: string | object, type?: string) {
      const { value } = await submit(
        key,
        input,
        input === undefined ? null : revision,
        undefined,
        type,
      );
      if (value.status !== "committed") throw new Error(key + ":" + JSON.stringify(value));
      revision = BigInt(value.revision);
    }
    await play("join");
    const axe = "beacon.axe-01";
    await play("axe", { kind: "pickup", objectId: axe });
    await play("out", "north");
    await play(
      "hold",
      { action: { kind: "hold-for", personId: porter, objectId: axe } },
      "visitor.commons",
    );
    expect(
      await sql(
        "SELECT payload->'fact'->>'helper' FROM clockgrove.events WHERE command_id='hold' AND event_type='visitor.commons'",
      ),
    ).toBe(porter);
    await play("back", "south");
    await play("take", take);
    // The mate trusts the keeper most. The porter is already holding the visitor's axe.
    await friendship(sql, target, mate, keeper, 9000);
    await friendship(sql, target, keeper, mate, 6000);
    await friendship(sql, target, keeper, pilot, 8000);
    await friendship(sql, target, keeper, porter, 9500);
    await play("chair", { kind: "pickup", objectId: "beacon.chair" });
    const events = async (type: string) => {
      const rows: unknown[] = JSON.parse(
        await sql(
          `SELECT coalesce(json_agg(payload->'kernelEvent' ORDER BY partition_sequence),'[]') FROM clockgrove.events WHERE event_type='${type}'`,
        ),
      );
      return rows.map(
        (row) => (decodeCanonicalNode(row) as { payload: { objectId: string } }).payload,
      );
    };
    const arrivals = () => events("character.arrived");
    expect(await arrivals()).toMatchObject([
      { objectId: pilot, spaceId: "beacon.hall", answeredCall: keeper },
    ]);
    const competing = await submit(
      "leave",
      { characterId: pilot, action: { kind: "go", exit: "north" } },
      revision,
      undefined,
      "visitor.ask",
    );
    expect(competing.value).toMatchObject({
      status: "refused",
      refusal: { code: "declined", reason: "I need to stay here and help." },
    });
    // A preview inherits both the arrival and the caller's evidence at the cut.
    const preview = await withClient(fixture.environment, async (client) => {
      const { tenantId, worldId, timelineId: parentTimelineId } = target;
      const artifacts = new PostgreSqlArtifactStore(client);
      const cut = BigInt(await sql("SELECT max(partition_sequence) FROM clockgrove.events"));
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
      const privacyCeiling = {
        version: 1,
        allowedCategories: ["public_scene", "private_cognition"],
      };
      await sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-command','runtime:world-author'],
        privacy_ceiling='${JSON.stringify(privacyCeiling)}' WHERE principal_id='reader'`);
      // The keeper starts in the hall, outside the reader's original partition.
      await sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,'beacon.hall',principal_id,'hall-reader',persona_id,roles,grants,privacy_ceiling,now()
        FROM clockgrove.world_memberships WHERE membership_id='reader-member'`);
      const member = {
        version: 1,
        ...target,
        spaceId: route.spaceId,
        ...identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-author"],
        privacyCeiling,
        correlationId: "attendance",
        requestId: "attendance",
        codeVersion: "test",
        protocolVersion: 1,
      };
      const { branchTimelineId } = await new PostgreSqlTimelineForks(client, { artifacts }).fork(
        constructTrustedExecutionContext(member),
        decodeForkRequest({
          version: 1,
          tenantId,
          worldId,
          parentTimelineId,
          forkRequestId: "attendance",
        }),
      );
      const timelineId = decodeOpaqueId(branchTimelineId, "TimelineId");
      await new PostgreSqlBranchTimelines(client, { artifacts, decodeResource }).materialize(
        constructTrustedExecutionContext({
          ...member,
          timelineId,
          privacyCeiling: authorization.privacyCeiling,
        }),
        { tenantId, worldId, timelineId, partitionId: route.partitionId },
      );
      return timelineId;
    });
    const previewRequest = await submit(
      "preview-leave",
      { characterId: pilot, action: { kind: "go", exit: "north" } },
      revision,
      identity,
      "visitor.ask",
      preview,
    );
    expect(previewRequest.value).toMatchObject({
      status: "refused",
      refusal: { code: "declined", reason: "I need to stay here and help." },
    });
    async function advance(through: bigint) {
      const advanced = await withClient(fixture.environment, (client) =>
        advanceDueWork(
          { ...provisioned.partition, through },
          {
            journal: new PostgreSqlWorldCommandJournal(client),
            dueWork: new PostgreSqlDueWorkReader(client),
            behavior: provisioned.behavior,
            visitors,
            perception: new PostgreSqlCommandOwner(client).behaviorPorts(
              provisioned.authorization,
              { ...target, spaceId: route.spaceId },
            ).perception,
          },
        ),
      );
      const value = advanced.commands.at(-1)!.value;
      if (value.status !== "committed") throw new Error(JSON.stringify(value));
      expect(advanced.status).toBe("advanced");
      revision = BigInt(value.revision);
    }
    const routines = async () =>
      (await events("routine.selected")).filter((event) => event.objectId === pilot);
    await advance(100_000n);
    expect(await routines()).toHaveLength(0);
    await play("return", { kind: "drop", objectId });
    await advance(160_000n);
    expect(await routines()).toHaveLength(1);
    expect(await arrivals()).toHaveLength(1);
    await expectHistoryReplayInert({
      sql,
      scope: { ...target, ...route },
      withSqlClient: (read) => withClient(fixture.environment, read),
    });
  });
});
