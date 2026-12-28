// test-tier: 1
// test-seconds: 49
// test-claim: A lethal step repeats its private question and only confirmation ends saves and undo.
// test-reason: A served private world must commit the wake and the history boundary together.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { undoing } from "./private-world-undo-fixture.js";
import { truthOf } from "./world-fixture.js";

it.for(["local", "crossing"])(
  "recalls the fatal choice and ends every saved point only on confirmation (%s)",
  async (route, { onTestFinished }) => {
    const wakeSpaceId = route === "crossing" ? "beacon.tower" : "beacon.gallery";
    const { world, fixture, call } = await (await guestWorlds(onTestFinished))(
      "final",
      true,
      undefined,
      {
        time: "play",
        ...(route === "crossing" && {
          behavior: {
            places: [
              {
                placeId: "beacon.below",
                spaces: ["beacon.gallery", "beacon.hall", "beacon.store"],
              },
              { placeId: "beacon.above", spaces: ["beacon.tower"] },
            ],
          },
        }),
        policy: () => ({
          actLengths: { care: 1 },
          carrying: true,
          game: { harm: true },
          playerNeeds: {
            finalDeath: true,
            dangers: [
              {
                spaceId: "beacon.hall",
                warnings: [{ afterMs: 0, text: "Smoke!" }],
                fatalAfterMs: 180000,
              },
            ],
            setback: {
              wakeSpaceId,
              healthCost: 1700,
              drop: "all",
              extinguish: false,
            },
          },
        }),
      },
    );
    const sql = truthOf(fixture as never);
    const { start, act, undo, look: sharedLook } = undoing(world, call, sql);
    const mine = await start();
    const { token, scope } = mine;
    const saves = () =>
      sql(
        `SELECT count(*) FROM clockgrove.undo_points WHERE timeline_id='${scope.timelineId}' AND saved`,
      );
    expect(
      (await call("shared_carry", { token, act: "pickup", thingId: "beacon.hammer" })).value.outcome
        .status,
    ).toBe("committed");
    let reply = (await call("shared_sleep", { token, minutes: 5, key: "nap" })).value;
    while (reply.outcome.status === "pending")
      reply = (await call("shared_retry", { token, retry: reply.outcome.retry })).value;
    const friend = (await call("enter_world", { invitation: mine.invitation })).value;
    for (const who of [mine, friend])
      expect(await act(who, "undo-save")).toMatchObject({ saved: true });
    const step = async (action: object) =>
      (await call("play_act", { token, action })).value.outcome;
    const warning = await step({ kind: "fatal" });
    const question = `Smoke! You will die and wake in ${route === "crossing" ? "Lantern room" : "Chart gallery"} with 8300 health. You will drop everything you carry in Lighthouse hall, including Hammer. Everyone’s saved points will be erased. You cannot undo this death. Take the fatal step?`;
    expect(warning).toMatchObject({
      code: "confirmation-required",
      reason: question,
      confirm: expect.any(String),
    });
    const look = async (key: string) => (await call("play_look", { token: key })).value.look;
    const choice = (await look(token)).condition.fatalQuestion;
    expect(choice).toEqual({
      question,
      yes: { kind: "fatal", confirm: warning.confirm },
      no: "Leave the step unconfirmed.",
    });
    expect((await look(friend.token)).condition.fatalQuestion).toBeUndefined();
    expect(await saves()).toBe("2");
    // Exercise the deferred trigger on a preview stream, rolling back the fixture before live play.
    const preview = await sql(`
    BEGIN;
    INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
      SELECT tenant_id, world_id, 'preview', 'branch', timeline_id FROM clockgrove.undo_lines
      WHERE timeline_id='${scope.timelineId}';
    INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id)
      SELECT tenant_id, world_id, timeline_id, 'partition', 'room' FROM clockgrove.timelines WHERE timeline_id='preview';
    INSERT INTO clockgrove.streams (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id)
      SELECT tenant_id, world_id, timeline_id, partition_id, space_id, 'care'
      FROM clockgrove.timeline_partitions WHERE timeline_id='preview';
    INSERT INTO clockgrove.journal_events (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
      event_id, stream_sequence, partition_sequence, event_type, schema_version, simulation_time, command_id,
      correlation_id, privacy_class, payload_hash, attribution, policy_versions, payload, event_bytes)
      SELECT tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
        'death', 1, 1, 'visitor.care', 2, 0, 'step', 'step', 'public_scene', 'hash', '{}', '{}',
        '{"action":{"kind":"fatal"},"finalDeath":true}', ''
      FROM clockgrove.streams WHERE timeline_id='preview';
    SET CONSTRAINTS clockgrove.final_death_ends_undo IMMEDIATE;
    SELECT count(*) FILTER (WHERE saved), bool_or(NOT saved AND NOT entry)
      FROM clockgrove.undo_points WHERE timeline_id='${scope.timelineId}';
    ROLLBACK;
  `);
    expect(preview).toContain("INSERT 0 1\nSET CONSTRAINTS\n2|t");
    const confirmed = (await call("play_act", { token, action: choice.yes })).value;
    expect(confirmed.outcome).toMatchObject({ status: "committed" });
    const awake = route === "crossing" ? { ...mine, token: confirmed.token } : mine;
    if (route === "crossing")
      expect(confirmed.outcome.crossing).toMatchObject({ spaceId: wakeSpaceId });
    await expect.poll(async () => (await sharedLook(awake)).place.id).toBe(wakeSpaceId);
    const hammer = decodeCanonicalNode(
      JSON.parse(
        await sql(
          `SELECT value FROM clockgrove.partition_state_rows WHERE timeline_id='${scope.timelineId}' AND collection='thing' AND row_key='beacon.hammer'`,
        ),
      ),
    );
    expect(hammer).toMatchObject({ spaceId: "beacon.hall" });
    expect(hammer).not.toHaveProperty("heldBy");
    expect((await look(awake.token)).condition).toMatchObject({ health: 8300 });
    expect((await look(awake.token)).condition.fatalQuestion).toBeUndefined();
    expect(await saves()).toBe("0");
    expect(await act(friend, "undo-return")).toMatchObject({ code: "no-saved-point" });
    expect(await undo(awake)).toMatchObject({ code: "nothing-to-undo" });
  },
);
