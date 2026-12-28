// test-tier: 1
// test-seconds: 35
// test-claim: Resident rounds continue across places, wait quietly and meet guests in the room they reach.
// test-reason: Requires the live guest tools, PostgreSQL place dispatch and replay.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { gallery, hall, journey, keeper } from "./living-play.js";

const walk = { kind: "go", exit: "north" };
const round = { actorId: keeper, startSpaceId: hall, intervalMs: 10000, steps: [walk] };
const policy = { livingOnly: true, carrying: true, actLengths: { move: 10000 } };

it("continues a round across places with models off and quiet blocked retries", async (ctx) => {
  const tower = "beacon.tower";
  const { act, events, replays } = await journey(ctx, {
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
  const records = async (type: string) =>
    (await events())
      .filter((e) => e.type === type)
      .map(
        (e) =>
          decodeCanonicalNode(e.payload.kernelEvent) as {
            simulationTime: bigint;
            payload: { spaceId?: string; actorId?: string };
          },
      );
  const arrivals = async () => (await records("place.arrived")).map((e) => e.payload.spaceId);
  await act(walk);
  await act({ kind: "go", exit: "south" });
  await expect.poll(arrivals).toEqual([tower]);
  await act(walk);
  await act({ kind: "go", exit: "south" });
  await expect.poll(arrivals).toEqual([tower, gallery]);
  expect(
    (await records("resident.stepped"))
      .filter((e) => e.payload.actorId === "beacon.pilot")
      .map((e) => e.simulationTime),
  ).toEqual([100000n, 110000n]);
  await replays(gallery);
  await replays(tower);
});

it("allows talk after walking to a resident away from the membership room", async (ctx) => {
  const { ada, act, run } = await journey(ctx, {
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
  expect(reply.outcome).toMatchObject({ status: "committed", reply: { speaker: { id: keeper } } });
});
