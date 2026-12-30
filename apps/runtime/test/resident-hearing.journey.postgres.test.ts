// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A standing sound reaches only the pilot, in order with another sound, live and after
//   recovery. Talk recalls the change without the cause and undo removes it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextInspection, TalkReceipt } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { lid } from "./resident-witness.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("remembers the hum breaking off and returning from above", async ({ onTestFinished }) => {
  if (!isNativeWorldOwnerChild()) {
    const pack = await mkdtemp(join(tmpdir(), "resident-hearing-"));
    onTestFinished(() => rm(pack, { recursive: true, force: true }));
    const fixture = await buildVisitorWorldSource(true);
    // The lamp is in the tower with the hum, but cannot hear it.
    const perceptionPath = "policies/perception.json";
    const perception = decodeResource(fixture.resources[perceptionPath]!, perceptionPath) as Json;
    perception.actors.unshift("beacon.lamp");
    perception.policy.occlusions.push({ observerId: "beacon.lamp", modality: "sound" });
    const updated = encodeResource(perception);
    fixture.resources[perceptionPath] = updated;
    fixture.manifest.policies.find((entry: Json) => entry.path === perceptionPath).sha256 =
      await sha256Hex(updated);
    const path = "policies/disclosure.json";
    const bytes = encodeResource({
      type: "clockgrove.disclosure-policy",
      schemaVersion: 1,
      actors: [{ actorId: "beacon.pilot", withhold: [] }],
    });
    fixture.resources[path] = bytes;
    fixture.manifest.policies.push({
      id: "beacon.disclosure",
      version: 1,
      path,
      sha256: await sha256Hex(bytes),
    });
    const source = await editVisitorPolicy(fixture, (policy) => ({
      ...policy,
      fastenings: [{ ...lid, fastened: true }],
      entities: policy.entities.map((e) =>
        e.id === "beacon.hammer" ? { ...e, light: { flame: true, heat: true } } : e,
      ),
      standingSounds: [
        {
          id: "hum",
          spaceId: "beacon.tower",
          radius: 1,
          silentWhenBurningIn: ["beacon.hall"],
          description: "A low hum",
          fromByExit: { up: "from above." },
          stopped: "It fades.",
          returned: "It resumes.",
        },
      ],
    }));
    await writePack(pack, source);
    await runNativeWorldOwnerProcess(
      "apps/runtime/test/resident-hearing.journey.postgres.test.ts",
      pack,
    );
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants||
          ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`);
      const submit = async (key: string, type: string, fields: object = {}) => {
        const result = await owner.submit({
          ...advanceCommand(owner.world, key, 0n, null),
          type,
          payload: { schemaVersion: 1, ...fields },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      };
      const scene = (name: string, extra = {}) =>
        owner.request(`/scene/${name}?${new URLSearchParams({ ...owner.scope, ...extra })}`, null);
      const change = (kind: string) =>
        submit(kind, "visitor.sense", { action: { kind, target: "beacon.hammer" } });
      const heard = async () => {
        await scene("perception-passes");
        return JSON.parse(
          await owner.sql(`SELECT coalesce(json_agg(json_build_array(actor_id, event_type, payload->'perceived') ORDER BY actor_id, actor_sequence),'[]')
        FROM clockgrove.cognitive_events WHERE command_id IN ('light','extinguish') AND event_type IN ('PerceptionRecorded','EpisodeRecorded')`),
        );
      };
      const stop = "I heard a sound stop: A low hum from above. It fades.";
      const start = "I heard a sound start again: A low hum from above. It resumes.";
      const saw = (lightAction: string) => [
        [
          "beacon.master",
          "PerceptionRecorded",
          {
            spaceId: "beacon.hall",
            regionIds: [],
            simulationTime: 100000,
            actorId: "persona-runtime",
            targetId: "beacon.hammer",
            lightAction,
          },
        ],
        ["beacon.master", "EpisodeRecorded", null],
      ];
      const pair = (standingSound: string) => [
        [
          "beacon.pilot",
          "PerceptionRecorded",
          { spaceId: "beacon.gallery", regionIds: [], simulationTime: 100000, standingSound },
        ],
        ["beacon.pilot", "EpisodeRecorded", null],
      ];
      await submit("join", "visitor.join");
      await change("light");
      expect(
        await owner.sql(
          `SELECT payload->'observers' FROM clockgrove.events WHERE command_id='light' AND event_type='visitor.hearing'`,
        ),
      ).toBe('["beacon.pilot"]');
      expect(await heard()).toEqual([...saw("light"), ...pair(stop)]);
      await submit("between", "visitor.sound", { action: { kind: "sing" } });
      await scene("perception-fault", { on: "true" });
      await change("extinguish");
      expect(await heard()).toEqual([...saw("light"), ...pair(stop)]);
      await scene("perception-fault", { on: "false" });
      await submit("north", "visitor.move", { exit: "north" });
      await submit("near", "visitor.sound", { action: { kind: "whistle" } });
      expect(await heard()).toEqual([
        ...saw("light"),
        ...saw("put out"),
        ...pair(stop),
        ...pair(start),
      ]);

      expect(
        await owner.sql(`SELECT string_agg(command_id,',' ORDER BY actor_sequence) FROM clockgrove.cognitive_events
      WHERE actor_id='beacon.pilot' AND event_type='PerceptionRecorded' AND command_id IN ('light','between','extinguish')`),
      ).toBe("light,between,extinguish");
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields });
      const created = await post("/v1/runtime/conversations/create", { actorId: "beacon.pilot" });
      const { sessionId } = created.body as { sessionId: string };
      const talk = await post("/v1/runtime/talk", {
        sessionId,
        messageId: "ask",
        text: "Did you hear a sound?",
      });
      expect(talk.status, JSON.stringify(talk.body)).toBe(200);
      const { reply } = talk.body as TalkReceipt;
      expect(reply.text).toContain(stop);
      expect(reply.text).toContain(start);
      const inspection = await post("/v1/runtime/context/inspect", { sessionId, turn: 1 });
      expect(inspection.status).toBe(200);
      const { manifest, reassembledHash } = inspection.body as ContextInspection;
      expect(reassembledHash).toBe(manifest.manifestHash);
      const included = manifest.entries
        .filter((e) => e.source === "episode" && e.decision === "included")
        .map((e) => e.sourceId);
      const memories = await owner.sql(
        `SELECT string_agg(payload->>'episodeId',',') FROM clockgrove.cognitive_events WHERE actor_id='beacon.pilot' AND event_type='EpisodeRecorded' AND command_id IN ('light','extinguish')`,
      );
      expect(included).toEqual(expect.arrayContaining(memories.split(",")));

      // Open the same line a private world starts with. Undo a physical act and a visitor act.
      await submit("south", "visitor.move", { exit: "south" });
      const { tenantId, worldId, timelineId } = owner.scope;
      await owner.sql(
        `INSERT INTO clockgrove.undo_lines (tenant_id,world_id,timeline_id) VALUES ('${tenantId}','${worldId}','${timelineId}')`,
      );
      await submit("again", "visitor.sense", {
        action: { kind: "light", target: "beacon.hammer" },
      });
      await scene("perception-passes");
      const again = () =>
        owner.sql("SELECT count(*) FROM clockgrove.cognitive_events WHERE command_id='again'");
      expect(await again()).toBe("4");
      const revision = BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
      const covered = await owner.submit({
        ...advanceCommand(owner.world, "cover", 0n, revision),
        type: "containment.put",
        payload: { schemaVersion: 1, objectId: "beacon.hammer", containerId: "beacon.chest" },
      });
      expect(covered.status, JSON.stringify(covered.body)).toBe(200);
      await scene("perception-passes");
      const returned = () =>
        owner.sql(
          `SELECT payload->'perceived'->>'standingSound' FROM clockgrove.cognitive_events WHERE command_id='cover' AND actor_id='beacon.pilot' AND payload->>'sourceEventType'='visitor.hearing' AND event_type='PerceptionRecorded'`,
        );
      expect(await returned()).toBe(start);
      expect(
        await owner.sql(
          `SELECT payload->'perceived'->>'actorId' FROM clockgrove.cognitive_events WHERE command_id='cover' AND actor_id='beacon.master' AND payload->'perceived'->>'lightAction'='cover'`,
        ),
      ).toBe("persona-runtime");
      await submit("uncover", "visitor.commons", { action: { kind: "undo" } });
      expect(await returned()).toBe("");
      expect(await again()).toBe("4");
      await submit("back", "visitor.commons", { action: { kind: "undo" } });
      expect(await again()).toBe("0");
      expect(await heard()).toEqual([
        ...saw("light"),
        ...saw("put out"),
        ...pair(stop),
        ...pair(start),
      ]);
    },
    { referenceModel: true },
  );
});
