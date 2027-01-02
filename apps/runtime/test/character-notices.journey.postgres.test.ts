// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: On a live world a character's rules answer a visitor's giving, taking, returning, picking
//   up, putting down and putting away each by its own rule and no other, one who could not see it
//   answers nothing, and what is remembered is the deeds alone; with no model, and the history replays exactly
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

process.env.NATIVE_RULE_EXECUTION = "on";

it("answers each act of a visitor by the rule for that act alone", async () => {
  await runNativeWorldOwnerJourney("fixture+acts", async (owner) => {
    const act = async (key: string, type: string, fields: object = {}, status = 200) => {
      const revision = BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
      const command = advanceCommand(owner.world, key, 0n, revision);
      const result = await owner.submit({
        ...command,
        type,
        payload: { schemaVersion: 1, ...fields },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      if (status === 409) {
        expect(decodeCanonicalNode(result.body)).toMatchObject({
          events: [],
          value: { refusal: { code: "confirmation-required" } },
        });
        return;
      }
      for (const pass of ["perception-passes", "rule-passes"]) {
        const path = `/scene/${pass}?${new URLSearchParams(owner.scope)}`;
        expect((await owner.request(path, null)).status).toBe(200);
      }
    };
    const move = (key: string, kind: string, thing: string, more: object = {}) =>
      act(key, "visitor.mobility", { action: { kind, objectId: `beacon.${thing}`, ...more } });
    const chest = { containerId: "beacon.chest" };

    await act("join", "visitor.join");
    await move("lift", "pickup", "hammer");
    await move("stow", "placeInContainer", "hammer", chest);
    await move("fetch", "removeFromContainer", "hammer", chest);
    await move("set", "drop", "hammer");
    await move("steal", "pickup", "glass");
    const action = { kind: "drop", objectId: "beacon.glass" };
    await act("warn-repay", "visitor.mobility", { action }, 409);
    await act("repay", "visitor.mobility", { action, confirmCommandId: "warn-repay" });
    await move("axe", "pickup", "axe-01");
    const recipient = { kind: "character", objectId: "beacon.master" };
    await move("gift", "give", "axe-01", { recipient });
    await move("again", "pickup", "hammer");
    await act("leave", "visitor.leave");

    expect(
      await owner.sql(`SELECT string_agg(concat_ws(' ',trigger_command_id,rule_id,disposition),',' ORDER BY recorded_at)
        FROM clockgrove.rule_firings`),
    ).toBe(
      [
        "lift beacon.master-picked-up committed",
        "stow beacon.master-put-away committed",
        "fetch beacon.master-picked-up committed",
        "set beacon.master-put-down committed",
        "steal beacon.master-took committed",
        "repay beacon.master-returned committed",
        "axe beacon.master-picked-up committed",
        "gift beacon.master-gave committed",
        "again beacon.master-picked-up committed",
        "leave beacon.master-put-down committed",
      ].join(),
    );
    // One perception of each act, the keeper's own; and an episode of each act and a belief of each deed.
    expect(
      await owner.sql(`SELECT string_agg(concat_ws(' ',actor_id,event_type,acts),',' ORDER BY event_type)
        FROM (SELECT actor_id,event_type,count(*) AS acts FROM clockgrove.cognitive_events
          WHERE event_type='BeliefRevised' OR payload->>'sourceEventType'='visitor.mobility'
          GROUP BY actor_id,event_type) AS kept`),
    ).toBe(
      "beacon.master BeliefRevised 3,beacon.master EpisodeRecorded 10,beacon.master PerceptionRecorded 10",
    );
    await expectHistoryReplayInert(owner);
  });
}, 180_000);
