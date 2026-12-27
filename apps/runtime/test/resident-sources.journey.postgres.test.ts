// test-tier: 0
// test-seconds: 12
// test-claim: A living resident remembers changes in earshot from carried, broken and dead
//   sources and from lamps, ignition, spread and water. Recovery preserves the private account.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  crate,
  desk,
  elementSource,
  jug,
  lantern,
  stool,
} from "../../../packages/simulator/test/fixtures/elements-game.js";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { recordedResponse } from "./referee-scenarios.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerJourney,
} from "./world-owner/native-harness.js";

async function soundingWorld() {
  const source = await buildVisitorWorldSource(false, true);
  const { manifest, resources } = source;
  const fire = await elementSource(
    [
      ["chest", "material", "pine"],
      ["chair", "material", "pine"],
      ["chair", "mass", 2000],
      ["desk", "material", "oak"],
      ["hammer", "material", "brass"],
      ["glass", "material", "clay"],
      ["glass", "capacity", 4],
      ["glass", "holds", "water"],
      ["glass", "amount", 4],
    ],
    { fire: true },
  );
  manifest.facts = fire.manifest.facts;
  manifest.elementClasses = fire.manifest.elementClasses;
  manifest.randomStreams.push({ ...manifest.randomStreams[0], name: "lifecycle" });
  const path = "policies/perception.json";
  const template = await buildVisitorWorldSource(true);
  const perception = decodeResource(template.resources[path]!, path) as Json;
  perception.policy.occlusions.push({ observerId: "beacon.master", modality: "sound" });
  resources[path] = encodeResource(perception);
  manifest.policies.push({
    id: "beacon.perception",
    version: 1,
    path,
    sha256: await sha256Hex(resources[path]),
  });
  const sound = (id: string) => ({
    id,
    description: id,
    stopped: "Gone.",
    returned: "Back.",
    radius: 1,
    fromByExit: { south: "below." },
  });
  return editVisitorPolicy(source, (policy) => ({
    ...policy,
    game: { fire: true },
    mobility: {
      ...policy.mobility,
      archetypes: [...policy.mobility!.archetypes, { id: "beacon.glass-kind", mobility: "world" }],
    },
    entities: policy.entities.map((e) => (e.id === lantern ? { ...e, light: true } : e)),
    standingSounds: [
      { ...sound("hum"), spaceId: "beacon.hall", silentWhenBurningIn: ["beacon.hall"] },
      { ...sound("ring"), entityId: jug },
      { ...sound("breath"), entityId: "beacon.master" },
      { ...sound("tick"), entityId: lantern, radius: 0 },
    ],
  }));
}

it("remembers the last audible bearing and hears fire change the hall", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-sources-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  if (!isNativeWorldOwnerChild()) await writePack(directory, await soundingWorld());
  await runNativeWorldOwnerJourney(
    directory,
    async (owner) => {
      const { sql, submit, scope, world } = owner;
      await sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe');
    INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd) VALUES ('${scope.tenantId}','${scope.worldId}',true,1000000)`);
      const revision = async () =>
        BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const act = async (key: string, type: string, fields: object = {}, status = 200) => {
        const result = await submit({
          ...advanceCommand(world, key, 0n, await revision()),
          type,
          payload: { schemaVersion: 1, ...fields },
        });
        expect(result.status, JSON.stringify([key, result.body])).toBe(status);
      };
      const pick = (objectId: string) =>
        act(`take-${objectId}`, "visitor.mobility", { action: { kind: "pickup", objectId } });
      const lamp = (key: string, kind: string) =>
        act(key, "visitor.sense", { action: { kind, target: lantern } });
      const heat = (targetId: string) =>
        act(`heat-${targetId}`, "visitor.commons", {
          action: { kind: "hold", objectId: lantern, targetId },
        });
      const pour = (into: string) =>
        act(`pour-${into}`, "visitor.commons", { action: { kind: "pour", objectId: jug, into } });
      await act("join", "visitor.join");
      await pick(lantern);
      await act("north", "visitor.move", { exit: "north" });
      await act("south", "visitor.move", { exit: "south" });
      await pick(jug);
      await lamp("light", "light");
      await heat(desk);
      await lamp("dark", "extinguish");
      await pour(desk);
      await pick(stool);
      await act("stow", "visitor.mobility", {
        action: { kind: "placeInContainer", objectId: stool, containerId: crate },
      });
      await lamp("relight", "light");
      await heat(stool);
      await lamp("out", "extinguish");
      await act("drop", "visitor.mobility", { action: { kind: "drop", objectId: jug } });
      await act("break", "visitor.use", { toolId: lantern, targetId: jug, use: "strike" });
      await act("listen", "visitor.sense", { action: { kind: "listen" } });
      const blow = { toolId: lantern, targetId: "visitor-object-0", action: "Strike the keeper." };
      await act("warn", "visitor.referee", blow, 409);
      await act("death", "visitor.referee", { ...blow, confirmCommandId: "warn" });
      // One decision interval after the fixture's birth. Only the crate catches exposed.
      const spread = await submit(advanceCommand(world, "spread", 160000n, await revision()));
      expect(spread.status, JSON.stringify(spread.body)).toBe(200);
      const passes = await owner.request(
        `/scene/perception-passes?${new URLSearchParams(scope)}`,
        null,
      );
      expect(passes.status).toBe(200);
      const heard =
        await sql(`SELECT json_agg(json_build_array(actor_id,command_id,event_type,payload->'perceived'->>'standingSound') ORDER BY actor_sequence)
      FROM clockgrove.cognitive_events WHERE payload->>'sourceEventType'='visitor.hearing'`);
      const pair = (key: string, words: string) => [
        ["beacon.pilot", key, "PerceptionRecorded", words],
        ["beacon.pilot", key, "EpisodeRecorded", null],
      ];
      const stop = "I heard a sound stop: hum below. Gone.";
      const start = "I heard a sound start again: hum below. Back.";
      expect(JSON.parse(heard),JSON.stringify([passes.body,await sql("SELECT string_agg(command_id||'/'||coalesce(payload->>'standingSound',event_type),',' ORDER BY partition_sequence) FROM clockgrove.events"),await sql("SELECT string_agg(command_id||'/'||event_type,',') FROM clockgrove.cognitive_events"),owner.logs().filter(x=>x.includes("perception frames")).slice(0,2)])).toEqual([
        ...pair("north", "I heard a sound start again: tick Back."),
        ...pair("south", "I heard a sound stop: tick Gone."),
        ...pair("light", stop),
        ...pair("pour-beacon.desk", start),
        ...pair("relight", stop),
        ...pair("out", start),
        ...pair("break", "I heard a sound stop: ring below. Gone."),
        ...pair("death", "I heard a sound stop: breath below. Gone."),
        ...pair("spread", stop),
      ]);
      await expectHistoryReplayInert(owner);
    },
    { modelTransport: async () => recordedResponse('{"proposal":{"kind":"kill"}}') },
  );
});
