// test-tier: 0
// test-seconds: 12
// test-claim: A standing sound reaches only the pilot, in order with speech, live and after
//   recovery, and Talk recalls the change without the cause.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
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
    const source = await editVisitorPolicy(await buildVisitorWorldSource(true), (policy) => ({
      ...policy,
      entities: policy.entities.map((e) => (e.id === "beacon.hammer" ? { ...e, light: true } : e)),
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
          await owner.sql(`SELECT coalesce(json_agg(json_build_array(actor_id, event_type, payload->'perceived') ORDER BY actor_sequence),'[]')
        FROM clockgrove.cognitive_events WHERE command_id IN ('light','extinguish') AND event_type IN ('PerceptionRecorded','EpisodeRecorded')`),
        );
      };
      const stop = "I heard a sound stop: A low hum from above. It fades.";
      const start = "I heard a sound start again: A low hum from above. It resumes.";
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
          `SELECT string_agg(event_type || payload::text,',') FROM clockgrove.events WHERE command_id='light'`,
        ),
      ).toContain("beacon.pilot");
      expect(await heard()).toEqual(pair(stop));
      await submit("between", "visitor.sound", { action: { kind: "sing" } });
      await scene("perception-fault", { on: "true" });
      await change("extinguish");
      expect(await heard()).toEqual(pair(stop));
      await scene("perception-fault", { on: "false" });
      await submit("north", "visitor.move", { exit: "north" });
      const recovered = await heard();
      expect(
        recovered,
        JSON.stringify([
          await owner.sql(
            `SELECT string_agg(event_type||partition_sequence::text,',' order by partition_sequence) FROM clockgrove.events`,
          ),
          await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors"),
          owner
            .logs()
            .filter((s) => s.includes("perception"))
            .slice(-3),
        ]),
      ).toEqual([...pair(stop), ...pair(start)]);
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
    },
    { referenceModel: true },
  );
});
