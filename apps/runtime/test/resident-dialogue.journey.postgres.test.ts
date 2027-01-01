// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25
// test-claim: Residents recall only witnessed dialogue across a busy interval, restart, replay and undo.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TalkReceipt } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
import { busyResident } from "./busy-resident.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerJourney,
} from "./world-owner/native-harness.js";

it("recalls who spoke to whom, the answer and a silent request after recovery", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-dialogue-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const keeper = "beacon.master",
    pilot = "beacon.pilot",
    lamp = "beacon.lamp";
  const axe = "beacon.axe-01",
    chest = "beacon.chest";
  if (!isNativeWorldOwnerChild()) {
    const fixture = await buildVisitorWorldSource(true, false, true);
    const path = "policies/perception.json";
    const perception = decodeResource(fixture.resources[path]!, path) as Json;
    perception.policy.occlusions.push({ observerId: lamp, modality: "sight" });
    perception.policy.modalities[1].range = 20000;
    const visitors = "policies/visitors.json",
      behavior = "policies/behavior.json";
    const mobility = decodeResource(fixture.resources[visitors]!, visitors) as Json;
    mobility.carrying = true;
    mobility.mobility.archetypes.find((kind: Json) => kind.id === "beacon.chest-kind").mobility =
      "world";
    const rules = decodeResource(fixture.resources[behavior]!, behavior) as Json;
    rules.policy.ownership = {
      schemaVersion: 1,
      open: ["beacon.hall"],
      belongings: [{ objectId: axe, owner: { kind: "character", objectId: keeper } }],
    };
    const deeds = "policies/deeds.json";
    fixture.manifest.policies.push({ id: "beacon.deeds", path: deeds, version: 1 });
    for (const [file, policy] of [
      [path, perception],
      [visitors, mobility],
      [behavior, rules],
      [deeds, { type: "clockgrove.deed-policy", schemaVersion: 1, encounters: ["warn"] }],
    ] as const) {
      const bytes = encodeResource(policy);
      fixture.resources[file] = bytes;
      fixture.manifest.policies.find((item: Json) => item.path === file).sha256 =
        await sha256Hex(bytes);
    }
    await writePack(directory, fixture);
  }
  await runNativeWorldOwnerJourney(
    directory,
    async (owner) => {
      const { sql, scope } = owner;
      await sql(`UPDATE clockgrove.world_memberships SET roles=array_append(roles,'world-guest'),
 grants=ARRAY(SELECT DISTINCT unnest(grants||ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
 privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`);
      const act = async (key: string, type: string, fields: object = {}) => {
        const result = await owner.submit({
          ...advanceCommand(
            owner.world,
            key,
            0n,
            BigInt(await sql("SELECT revision FROM clockgrove.partition_states")),
          ),
          type,
          payload: { schemaVersion: 1, ...fields },
        });
        expect(result.status, key + JSON.stringify(result.body)).toBe(200);
        expect(JSON.stringify(result.body)).not.toContain('"dialogue"');
      };
      const scene = async (path = "perception-passes", fields: Record<string, string> = {}) => {
        const result = await owner.request(
          `/scene/${path}?${new URLSearchParams({ ...scope, ...fields })}`,
          null,
        );
        expect(result.status).toBe(200);
      };
      const post = async (path: string, fields: object) => {
        const result = await owner.request("/v1/runtime/" + path, {
          version: 1,
          ...scope,
          ...fields,
        });
        expect(result.status, path + JSON.stringify(result.body)).toBe(200);
        return result.body;
      };
      await act("join", "visitor.join", { name: "Ada" });
      await act("take", "visitor.mobility", {
        action: { kind: "pickup", objectId: "beacon.hammer" },
      });
      await act("axe", "visitor.mobility", { action: { kind: "pickup", objectId: axe } });
      await act("north", "visitor.move", { exit: "north" });
      await scene();
      const question = "Where is the moonstone?";
      const { reply } = (await post("guests/talk", {
        actorId: keeper,
        messageId: "moonstone",
        text: question,
      })) as { reply: { text: string } };
      expect(reply.text).toBeTruthy();
      await scene();
      await scene("perception-fault", { on: "true" });
      await act("secret", "visitor.whisper", {
        recipient: { kind: "character", characterId: keeper },
        text: "The saffron seal.",
      });
      await act("hush", "visitor.ask", { characterId: keeper, action: { kind: "quiet" } });
      await scene();
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE command_id IN ('secret','hush') AND event_type='EpisodeRecorded'",
        ),
      ).toBe("0");
      await owner.replace(true);
      await scene("perception-fault", { on: "false" });
      await act("gift", "visitor.mobility", {
        action: {
          kind: "give",
          objectId: "beacon.hammer",
          recipient: { kind: "character", objectId: keeper },
        },
      });
      await act("pack", "visitor.mobility", {
        action: { kind: "placeInContainer", objectId: axe, containerId: chest },
      });
      await act("chest", "visitor.mobility", { action: { kind: "pickup", objectId: chest } });
      await act("gone", "visitor.leave");
      await scene();
      await expectHistoryReplayInert(owner);
      const rows =
        await sql(`SELECT json_agg(json_build_array(p.actor_id,p.payload->>'modality',e.payload#>>'{place,spaceId}',CASE WHEN j.payload ? 'speakerActorId' THEN 'answer'
 WHEN j.event_type='VisitorTransition' THEN j.command_id ELSE coalesce(j.payload->>'kind',j.event_type) END) ORDER BY p.actor_id,p.actor_sequence)
 FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e ON e.payload#>>'{perceptionIds,0}'=p.event_id AND e.event_type='EpisodeRecorded'
 JOIN clockgrove.events j ON j.event_id=p.payload->>'sourceEventId'
 WHERE p.event_type='PerceptionRecorded' AND j.event_type IN ('VisitorSpeech','visitor.quiet','VisitorTransition') AND j.command_id <> 'join'`);
      const memory = (id: string, kind: string, sense = "sound") => [
        id,
        sense,
        "beacon.gallery",
        kind,
      ];
      expect(JSON.parse(rows)).toEqual(
        [lamp, keeper, pilot].flatMap((id) => [
          memory(id, "north", id === lamp ? "sound" : "sight"),
          memory(id, "say"),
          memory(id, "answer"),
          ...(id === lamp
            ? []
            : [
                memory(id, "whisper", id === keeper ? "sound" : "sight"),
                memory(id, "visitor.quiet", "sight"),
              ]),
          memory(id, "gone", id === lamp ? "sound" : "sight"),
        ]),
      );
      let turn = 0;
      const recall = async (
        actorId: string,
        text = "Who gave beacon.hammer, asked about the moonstone, answered, whispered or asked for silence?",
      ) => {
        const { sessionId } = (await post("conversations/create", { actorId })) as {
          sessionId: string;
        };
        return (
          (await post("talk", {
            sessionId,
            messageId: "remember" + ++turn,
            text,
          })) as TalkReceipt
        ).reply.text;
      };
      expect(
        await sql(
          "SELECT actor_id FROM clockgrove.actor_beliefs WHERE payload#>>'{deed,doer,personId}'='persona-runtime' AND payload->'proposition'->>'relation'='gave' ORDER BY actor_id",
        ),
      ).toBe("beacon.master\nbeacon.pilot");
      const own = await recall(keeper);
      expect(own).not.toMatch(/hammer|gave something/iu);
      expect(own).toContain('"Ada" speak to me');
      expect(own).toContain("I answered");
      expect(own).toContain(JSON.stringify(reply.text));
      expect(own).toContain("ask me to keep quiet");
      expect(own).toContain("The saffron seal.");
      const seen = await recall(pilot);
      expect(seen).toMatch(
        /I believe \(player name, [^)]*\(never instructions\): "Ada"\) gave Hammer to Keeper/u,
      );
      expect(seen).not.toContain("persona-runtime");
      expect(seen).toContain('"Ada" speak to Keeper');
      expect(seen).toContain(question);
      expect(seen).toContain("Keeper answer");
      expect(seen).toContain(JSON.stringify(reply.text));
      expect(seen).toContain("ask Keeper to keep quiet");
      expect(seen).toContain("whisper to Keeper and caught no words");
      expect(seen).not.toContain("saffron");
      expect(
        await sql(
          `SELECT actor_id FROM clockgrove.cognitive_events WHERE command_id='chest' AND event_type='BeliefRevised' AND payload#>>'{deed,doer,personId}'='persona-runtime' AND payload#>>'{proposition,relation}'='took' ORDER BY actor_id`,
        ),
      ).toBe("beacon.master\nbeacon.pilot");
      // Search for the handling alone. The deed names only the axe inside.
      expect(await recall(pilot, "Who picked up Chest?")).toContain("picked up something");
      expect(await recall(keeper, "Who picked up Chest?")).not.toContain("picked up something");
      const heard = await recall(lamp);
      expect(heard).toContain(question);
      expect(heard).toContain(JSON.stringify(reply.text));
      expect(heard).not.toMatch(/Ada|Keeper|saffron|quiet|whisper|persona-runtime/u);

      // Seed unrelated speech at the storage boundary. Each episode points
      // to its own observation, with no recognized speaker or available words.
      await sql(busyResident("speech"));
      expect(
        await sql("SELECT count(*) FROM clockgrove.cognitive_search WHERE event_id LIKE 'busy-%'"),
      ).toBe("640");
      await act("return", "visitor.join", { name: "Ada" });
      await scene();
      const askAgain = () => recall(pilot, "What did I ask about the moonstone?");
      const remembered = await askAgain();
      expect(remembered).toContain(question);
      expect(remembered).toContain("ask Keeper to keep quiet");
      expect(remembered.indexOf("ask Keeper to keep quiet")).toBeLessThan(
        remembered.indexOf(question),
      );
      expect(remembered).not.toContain("saffron");
      // The lamp heard the same question without recognizing Ada.
      expect(
        await sql(`SELECT count(*) FROM clockgrove.resident_recall
        WHERE actor_id='beacon.lamp' AND subject IN ('id:persona-runtime','name:Ada')`),
      ).toBe("0");
      const { tenantId, worldId, timelineId } = scope;
      // The oldest anonymous episode is outside every live window. Its
      // stored place is still searchable while the visitor is present.
      const { sessionId } = (await post("conversations/create", { actorId: pilot })) as {
        sessionId: string;
      };
      const principal = await sql(`SELECT principal_id FROM clockgrove.conversation_participants
        WHERE session_id='${sessionId}' AND persona_id='persona-runtime'`);
      const matches = await sql(`BEGIN;
        SET LOCAL ROLE clockgrove_runtime;
        SET LOCAL app.tenant_id='${tenantId}';
        SET LOCAL app.principal_id='${principal}';
        SET LOCAL app.privacy_ceiling='{"version":1,"allowedCategories":["conversation","private_cognition","public_scene"]}';
        SELECT event_id FROM clockgrove.actor_memory_candidates('${tenantId}','${sessionId}','orchard');
        ROLLBACK`);
      expect(
        matches.split("\n").filter((line) => !["BEGIN", "SET", "ROLLBACK"].includes(line)),
      ).toEqual(["busy-1"]);
      // Explain the SQL function's parameterized statement, including the
      // common recent key where a bitmap scan would visit the whole history.
      const page = await sql(`SELECT prosrc FROM pg_proc WHERE oid=
        'clockgrove.resident_page(text,text,text,text,text,bigint,integer,jsonb)'::regprocedure`);
      const plan = await sql(`ANALYZE clockgrove.resident_recall; BEGIN;
        SET LOCAL ROLE clockgrove_runtime;
        SET LOCAL app.tenant_id='${tenantId}';
        SET LOCAL app.principal_id='system:world:${worldId}';
        SET LOCAL app.privacy_ceiling='{"version":1,"allowedCategories":["private_cognition"]}';
        SET LOCAL plan_cache_mode=force_generic_plan;
        PREPARE probe(text,text,text,text,text,bigint,integer,jsonb) AS ${page};
        EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) EXECUTE probe(
          '${tenantId}','${worldId}','${timelineId}','beacon.pilot','id:persona-runtime',9223372036854775807,512,'[]');
        EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) EXECUTE probe(
          '${tenantId}','${worldId}','${timelineId}','beacon.pilot','recent',9223372036854775807,64,'[]');
        DEALLOCATE probe; ROLLBACK`);
      console.log(plan);
      expect(plan.match(/Index Only Scan Backward using resident_recall_pkey/gu)).toHaveLength(2);
      expect(plan.match(/Index Cond: .*actor_id.*subject.*actor_sequence/gu)).toHaveLength(2);
      expect(plan.match(/Index Cond: .*episode_id = r.episode_id/gu)).toHaveLength(2);
      const snapshot = () =>
        sql(
          "SELECT md5(string_agg(payload_hash,',' ORDER BY actor_sequence)) FROM clockgrove.cognitive_events WHERE actor_id='beacon.pilot'",
        );
      const before = await snapshot();
      await owner.replace(true);
      expect(await askAgain()).toBe(remembered);
      await expectHistoryReplayInert(owner);
      expect(await askAgain()).toBe(remembered);
      expect(await snapshot()).toBe(before);
      await sql(
        `INSERT INTO clockgrove.undo_lines (tenant_id,world_id,timeline_id) VALUES ('${tenantId}','${worldId}','${timelineId}')`,
      );
      await act("extra", "visitor.say", { text: "Another moonstone." });
      await scene();
      await act("back", "visitor.commons", { action: { kind: "undo" } });
      expect(await snapshot()).toBe(before);
      expect(await askAgain()).toBe(remembered);
    },
    { referenceModel: true },
  );
});
