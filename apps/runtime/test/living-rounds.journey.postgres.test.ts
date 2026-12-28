// test-tier: 1
// test-seconds: 35
// test-claim: Resident rounds continue across places, wait quietly and meet guests in the room they reach.
// test-reason: Requires the live guest tools, PostgreSQL place dispatch and replay.
import { expect, it } from "vitest";
import { gallery, hall, journey, keeper } from "./living-play.js";

const walk = { kind: "go", exit: "north" };
const round = { actorId: keeper, startSpaceId: hall, intervalMs: 10000, steps: [walk] };
const policy = { livingOnly: true, carrying: true, actLengths: { move: 10000 } };

it("continues a round across places with models off and quiet blocked retries", async (ctx) => {
  const tower = "beacon.tower";
  const { act, read, replays } = await journey(ctx, {
    policy: {
      ...policy,
      residentRounds: [
        { ...round, steps: [walk, { kind: "go", exit: "up" }, { kind: "go", exit: "down" }] },
        {
          ...round,
          actorId: "beacon.pilot",
          startSpaceId: gallery,
          steps: [
            { kind: "go", exit: "south" },
            { kind: "go", exit: "east" },
          ],
        },
      ],
    },
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: [gallery, hall, "beacon.store"] },
        { placeId: "beacon.above", spaces: [tower] },
      ],
    },
  });
  const arrivals = () =>
    read(
      `SELECT clockgrove.order_told_field(payload,'spaceId') AS room FROM clockgrove.events WHERE event_type='place.arrived' ORDER BY journal_position`,
    );
  await act(walk);
  await act({ kind: "go", exit: "south" });
  await expect.poll(arrivals).toEqual([{ room: tower }]);
  await act(walk);
  await act({ kind: "go", exit: "south" });
  await act(walk);
  await expect.poll(arrivals).toEqual([{ room: tower }, { room: gallery }]);
  expect(
    await read(
      `SELECT simulation_time::text AS at FROM clockgrove.events WHERE event_type='resident.stepped' AND clockgrove.order_told_field(payload,'actorId')='beacon.pilot' ORDER BY simulation_time`,
    ),
  ).toEqual([{ at: "100000" }, { at: "110000" }]);
  await replays(gallery);
  await replays(tower);
});

it("allows talk after walking to a resident away from the membership room", async (ctx) => {
  const { ada, act, run, read } = await journey(ctx, {
    policy: {
      ...policy,
      residentRounds: [{ ...round, steps: [walk, { kind: "go", exit: "south" }] }],
    },
  });
  expect((await act(walk)).place.id).toBe(gallery);
  await act({ kind: "go", exit: "south" });
  const reply = await run("play_act", {
    token: ada.token,
    action: { kind: "talk", personId: keeper, text: "What do you need?" },
  });
  console.log(
    await read(
      "SELECT event_type,command_id LIKE 'guest-talk:%:said' as said,attribution ? 'personaId' as persona,attribution ? 'worldMembershipId' as member,space_id,payload->'witnesses' as witnesses,payload->'actorId' as actor, payload->'kind' as kind FROM clockgrove.events WHERE event_type IN ('VisitorSpeech','visitor.sound')",
    ),
  );
  expect(reply.outcome).toMatchObject({ status: "committed", reply: { speaker: { id: keeper } } });
});
