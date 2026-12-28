// test-tier: 1
// test-seconds: 9.5
// test-claim: Replay preserves force marks and footprints, and successive undos restore each earlier view and state.
// test-reason: Private play, journal recovery and undo must agree on the same PostgreSQL partition.
import { verifyPartitionReplay } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlArtifactStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { guestScope, guestWorlds, journalOf } from "./guest-shared-world.js";

it("replays the broken latch and trail and takes back the walk and force separately", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const hall = "beacon.hall";
  const gallery = "beacon.gallery";
  const game = await start("marks", true, undefined, {
    time: "play",
    steadyWeather: true,
    policy: {
      livingOnly: true,
      fastenings: [
        { id: "door", kind: "latch", on: { spaceId: hall, exit: "north" }, withstands: 1 },
      ],
    },
    facts: [
      { subject: gallery, fact: "footing", value: "soft" },
      { subject: hall, fact: "footing", value: "soft" },
    ],
  });
  const { call, world, fixture } = game;
  const { token } = (await call("play_start")).value;
  const at = await guestScope(world.origin, token);
  expect(at.worldId).not.toBe(world.scope.worldId);
  const principal = `system:world:${at.worldId}`;
  const [partition] = await journalOf(game).read(
    "SELECT partition_id FROM clockgrove.timeline_partitions WHERE timeline_id = $1",
    [at.timelineId],
    principal,
  );
  const scope = {
    tenantId: decodeOpaqueId(at.tenantId, "TenantId"),
    worldId: decodeOpaqueId(at.worldId, "WorldId"),
    timelineId: decodeOpaqueId(at.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(partition?.partition_id, "PartitionId"),
  };
  const authorization = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(principal, "PrincipalId"),
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  const client = fixture!.runtime;
  const ports = perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), authorization);
  const marks = async () => {
    const replay = await verifyPartitionReplay(authorization, scope, "exact", ports);
    expect(replay.mismatches).toEqual([]);
    expect(replay.full.state.weather.rainIntensity).toBe(0);
    const { fastenings, footprints } = replay.full.state;
    const { place } = (await call("play_look", { token })).value.look;
    return { fastenings, footprints, description: place.description };
  };
  const play = async (action?: object) => {
    const { value } = action
      ? await call("play_act", { token, action })
      : await call("play_undo", { token });
    expect(value.outcome).toMatchObject({ status: "committed" });
    return marks();
  };

  const before = await marks();
  const force = "The fastening bears marks of force.";
  expect(before.description).not.toContain(force);
  expect(before.footprints).toBeUndefined();
  const broken = await play({ kind: "force", target: "north" });
  expect(broken.fastenings?.latches).toEqual({ door: "broken" });
  expect(broken.description).toContain(force);
  expect(broken.footprints).toBeUndefined();
  const crossed = await play({ kind: "go", exit: "north" });
  expect(crossed.fastenings).toEqual(broken.fastenings);
  expect(crossed.footprints).toEqual([
    { spaceId: hall, exit: "north", direction: "toward", size: "medium", at: expect.any(BigInt) },
    { spaceId: gallery, exit: "south", direction: "from", size: "medium", at: expect.any(BigInt) },
  ]);
  expect(crossed.description).toContain("medium footprints leads from south.");
  expect(crossed.description).toContain(force);
  expect(await play()).toEqual(broken);
  expect(await play()).toEqual(before);
});
