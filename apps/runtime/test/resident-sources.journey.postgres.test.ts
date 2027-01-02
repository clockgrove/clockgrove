// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A living resident remembers changes in earshot from carried, broken and dead
//   sources and from lamps, ignition, spread and water. Recovery preserves the private account.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import type { TalkReceipt } from "@clockgrove/contracts";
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
      ["desk", "mass", 30000],
      ["hammer", "mass", 500],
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
  const behaviorPath = "policies/behavior.json";
  const behavior = decodeResource(resources[behaviorPath]!, behaviorPath) as Json;
  // The keeper dies before the fixture's first exposure, so the two stops have separate causes.
  behavior.policy.lifecycle.kinds[0].lifespanMs = 120000n;
  resources[behaviorPath] = encodeResource(behavior);
  manifest.policies.find((entry: Json) => entry.path === behaviorPath).sha256 = await sha256Hex(
    resources[behaviorPath],
  );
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
  const disclosure = "policies/disclosure.json";
  resources[disclosure] = encodeResource({
    type: "clockgrove.disclosure-policy",
    schemaVersion: 1,
    actors: [{ actorId: "beacon.pilot", withhold: [] }],
  });
  manifest.policies.push({
    id: "beacon.disclosure",
    version: 1,
    path: disclosure,
    sha256: await sha256Hex(resources[disclosure]),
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
    fire: true,
    mobility: {
      ...policy.mobility,
      archetypes: [...policy.mobility!.archetypes, { id: "beacon.glass-kind", mobility: "world" }],
    },
    entities: policy.entities.map((e) =>
      e.id === lantern ? { ...e, light: { flame: true, heat: true } } : e,
    ),
    fastenings: [
      { id: "lid", kind: "latch", on: { entityId: crate }, withstands: 1, fastened: false },
    ],
    standingSounds: [
      { ...sound("hum"), spaceId: "beacon.hall", silentWhenBurningIn: ["beacon.hall"] },
      { ...sound("rattle"), entityId: desk },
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
      await sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants||
          ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}';`);
      const revision = async () =>
        BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const act = async (key: string, type: string, fields: object = {}, status = 200) => {
        const result = await submit({
          ...advanceCommand(world, key, 0n, await revision()),
          type,
          payload: { schemaVersion: 1, ...fields },
        });
        expect(result.status, JSON.stringify([key, result.body])).toBe(status);
        if (status === 409)
          expect(decodeCanonicalNode(result.body)).toMatchObject({
            value: { refusal: { code: "confirmation-required" } },
            events: [],
          });
      };
      const confirm = async (key: string, type: string, fields: object) => {
        const confirmCommandId = `warn-${key}`;
        await act(confirmCommandId, type, fields, 409);
        await act(key, type, { ...fields, confirmCommandId });
      };
      const pick = (objectId: string) =>
        act(`take-${objectId}`, "visitor.mobility", { action: { kind: "pickup", objectId } });
      const lamp = (key: string, kind: string) =>
        act(key, "visitor.sense", { action: { kind, target: lantern } });
      const heat = (targetId: string) =>
        confirm(`heat-${targetId}`, "visitor.commons", {
          action: { kind: "hold", objectId: lantern, targetId },
        });
      await act("join", "visitor.join");
      await pick(lantern);
      await act("north", "visitor.move", { exit: "north" });
      await act("south", "visitor.move", { exit: "south" });
      expect(
        await sql(`SELECT count(*) FROM clockgrove.events
        WHERE command_id IN ('north','south') AND event_type='visitor.hearing'
          AND payload->>'soundId'='tick'`),
      ).toBe("0");
      await pick(jug);
      await lamp("light", "light");
      const fault = (on: boolean) =>
        owner.request(
          `/scene/perception-fault?${new URLSearchParams({ ...scope, on: String(on) })}`,
          null,
        );
      const settle = async () => {
        const passes = await owner.request(
          `/scene/perception-passes?${new URLSearchParams(scope)}`,
          null,
        );
        expect(passes.status).toBe(200);
      };
      await settle();
      expect((await fault(true)).status).toBe(200);
      await heat(desk);
      await lamp("dark", "extinguish");
      await act("douse", "visitor.commons", {
        action: { kind: "pour", objectId: jug, into: desk },
      });
      await settle();
      expect(
        await sql("SELECT count(*) FROM clockgrove.cognitive_events WHERE command_id='douse'"),
      ).toBe("0");
      expect((await fault(false)).status).toBe(200);
      await pick(stool);
      await act("stow", "visitor.mobility", {
        action: { kind: "placeInContainer", objectId: stool, containerId: crate },
      });
      await lamp("relight", "light");
      await heat(stool);
      await act("close", "visitor.fasten", { target: crate });
      await lamp("out", "extinguish");
      await act("drop", "visitor.mobility", { action: { kind: "drop", objectId: jug } });
      await confirm("break", "visitor.use", {
        action: { kind: "hit", toolId: lantern, targetId: jug },
      });
      const blow = { action: { kind: "hit", toolId: lantern, targetId: desk } };
      for (const key of ["mark", "crack"]) await confirm(key, "visitor.use", blow);
      await confirm("shatter", "visitor.use", blow);
      const death = await submit(advanceCommand(world, "death", 120000n, await revision()));
      expect(death.status, JSON.stringify(death.body)).toBe(200);
      // One decision interval after the fixture's birth. Only the crate catches exposed.
      const spread = await submit(advanceCommand(world, "spread", 160000n, await revision()));
      expect(spread.status, JSON.stringify(spread.body)).toBe(200);
      await settle();
      const heard =
        await sql(`SELECT json_agg(json_build_array(actor_id,command_id,event_type,payload->'perceived'->>'standingSound') ORDER BY actor_sequence)
      FROM clockgrove.cognitive_events WHERE payload->>'sourceEventType'='visitor.hearing'`);
      const pair = (key: string, words: string) => [
        ["beacon.pilot", key, "PerceptionRecorded", words],
        ["beacon.pilot", key, "EpisodeRecorded", null],
      ];
      const stop = "I heard a sound stop: hum below. Gone.";
      const start = "I heard a sound start again: hum below. Back.";
      expect(JSON.parse(heard)).toEqual([
        ...pair("north", "I heard a sound start again: tick Back."),
        ...pair("south", "I heard a sound stop: tick Gone."),
        ...pair("light", stop),
        ...pair("douse", start),
        ...pair("relight", stop),
        ...pair("out", start),
        ...pair("break", "I heard a sound stop: ring below. Gone."),
        ...pair("shatter", "I heard a sound stop: rattle below. Gone."),
        ...pair("death", "I heard a sound stop: breath below. Gone."),
        ...pair("spread", stop),
      ]);
      const post = (path: string, fields: object) =>
        owner.request(`/v1/runtime/${path}`, { version: 1, ...scope, ...fields });
      const look = await post("visitors/state", {});
      expect(look.status).toBe(200);
      expect(look.body).toMatchObject({ sounds: ["tick"] });
      const created = await post("conversations/create", { actorId: "beacon.pilot" });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const { sessionId } = created.body as { sessionId: string };
      const reply = await post("talk", {
        sessionId,
        messageId: "question",
        text: "Did you hear a sound?",
      });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect((reply.body as TalkReceipt).reply.text).toContain(stop);
      await expectHistoryReplayInert(owner);
    },
    {
      referenceModel: true,
    },
  );
});
