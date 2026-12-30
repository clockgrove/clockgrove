// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: In a world where no rule waits on a perception, the live rule pass fires a rule on who
//   holds a thing each time a visitor takes it up or puts it down, also at one world time and when
//   leaving ends a talk in the same act; and the history replays exactly
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

process.env.NATIVE_RULE_EXECUTION = "on";

it("fires a rule each time a thing comes into a visitor's hands or leaves them", async () => {
  await runNativeWorldOwnerJourney("fixture+held", async (owner) => {
    const act = async (key: string, type: string, fields: object = {}) => {
      const revision = BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
      const command = advanceCommand(owner.world, key, 0n, revision);
      const payload = { schemaVersion: 1, ...fields };
      const result = await owner.submit({ ...command, type, payload });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(decodeCanonicalNode(result.body)).toMatchObject({ outcome: "committed" });
      const passes = `/scene/rule-passes?${new URLSearchParams(owner.scope)}`;
      expect((await owner.request(passes, null)).status).toBe(200);
    };
    const move = (key: string, kind: string) =>
      act(key, "visitor.mobility", { action: { kind, objectId: "beacon.hammer" } });
    const time = () => owner.sql("SELECT simulation_time FROM clockgrove.partition_states");

    await act("join", "visitor.join");
    const began = await time();
    await move("take", "pickup");
    await move("down", "drop");
    await move("again", "pickup");
    // Leaving puts it down in the act that ends the talk, beside an event of the world's own.
    await act("greet", "visitor.say", { text: "How is the lamp?", actorId: "beacon.master" });
    await act("leave", "visitor.leave");
    expect(await time()).toBe(began);
    expect(
      await owner.sql(`SELECT string_agg(event_type,',' ORDER BY partition_sequence)
        FROM clockgrove.events WHERE command_id='leave' AND event_type IN ('visitor.mobility','exchange.ended')`),
    ).toContain("exchange.ended");
    expect(
      await owner.sql(`SELECT string_agg(concat_ws(' ',rule_id,disposition,trigger_command_id),',' ORDER BY recorded_at)
        FROM clockgrove.rule_firings`),
    ).toBe(
      [
        "beacon.held-rising committed take",
        "beacon.held-falling committed down",
        "beacon.held-rising committed again",
        "beacon.held-falling committed leave",
      ].join(),
    );
    await expectHistoryReplayInert(owner);
  });
}, 180_000);
