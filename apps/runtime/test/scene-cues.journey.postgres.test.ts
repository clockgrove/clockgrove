import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeObserverSceneMessage,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  type SceneTransientCue,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("sends positioned steps, declared effects, arrivals and weather once per committed source", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(
      "apps/runtime/test/scene-cues.journey.postgres.test.ts",
      "fixture/reference",
    );
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
    );
    const revision = async () =>
      BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
    const eventId = (command: string, type: string) =>
      owner.sql(
        `SELECT event_id FROM clockgrove.events WHERE command_id='${command}' AND event_type='${type}'`,
      );
    const exchanged = await owner.request(CONNECTION_TICKET_ROUTE, owner.scope);
    const { ticket } = decodeConnectionTicket(exchanged.body);
    const url = new URL("/v1/projection", (await owner.origin()).replace(/^http/u, "ws"));
    url.search = new URLSearchParams(owner.scope).toString();
    const socket = new WebSocket(url, [SCENE_PROTOCOL, `${SCENE_TICKET_PREFIX}${ticket}`]);
    const frames: string[] = [];
    socket.addEventListener("close", ({ code, reason }) => frames.push(`closed ${code} ${reason}`));
    const cues: SceneTransientCue[] = [];
    socket.addEventListener("message", ({ data }) => {
      const wire = JSON.parse(String(data));
      frames.push(wire.type === "cue" ? wire.payload.dedupeKey : wire.type);
      if (wire.type === "recovery") return;
      const frame = decodeObserverSceneMessage(wire);
      if (frame.type === "cue") {
        cues.push(frame.payload);
        return;
      }
      if (frame.projectionRevision === undefined) throw new Error("missing projection revision");
      socket.send(
        encodeSceneConnectionControl({
          protocolVersion: 1,
          type: "ack",
          revision: frame.projectionRevision,
          connectionVersion: 1,
        }),
      );
    });
    socket.addEventListener("open", () => {
      socket.send(
        encodeSceneConnectionControl({
          protocolVersion: 1,
          type: "resume",
          lastAppliedRevision: null,
        }),
      );
    });
    try {
      await expect.poll(() => frames).toContain("snapshot");
      const walk = {
        ...advanceCommand(owner.world, "cue-walk", 0n, await revision()),
        type: "movement.start",
        payload: {
          schemaVersion: 1,
          objectId: "fixture.keeper",
          destination: {
            kind: "pose",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [15100n, 8000n] },
          },
          unitsPerSecond: 1000n,
        },
      };
      const effect = { effect: "splash" };
      const before = owner.clock.now();
      const moved = await owner.submit(walk, effect);
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      await expect
        .poll(() => ({ frames, cues }))
        .toMatchObject({
          cues: expect.arrayContaining([
            expect.objectContaining({ kind: "animation_transition" }),
            expect.objectContaining({ kind: "footstep" }),
            expect.objectContaining({ kind: "splash" }),
          ]),
        });
      const after = owner.clock.now();
      const replay = await owner.submit(walk, effect);
      expect(replay.status, JSON.stringify(replay.body)).toBe(200);

      // The next commit's cue fences the replay on the same ordered socket.
      const rain = await owner.submit({
        ...advanceCommand(owner.world, "cue-rain", 0n, await revision()),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 7000 },
      });
      expect(rain.status, JSON.stringify(rain.body)).toBe(200);
      await expect
        .poll(() => ({ frames, last: cues.at(-1)?.kind }))
        .toMatchObject({ last: "particle" });
      const received = owner.clock.now();
      const start = await eventId("cue-walk", "movement.started");
      const arrival = await eventId("cue-walk", "movement.completed");
      const weather = await eventId("cue-rain", "weather.changed");
      const keeper = (x: string) => ({
        objectId: "fixture.keeper",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [x, "8000"] },
      });
      const delivered = cues.map(({ expiresAt, ...cue }) => {
        const expiry = Date.parse(expiresAt);
        expect(expiry).toBeGreaterThanOrEqual((cue.kind === "particle" ? after : before) + 2000);
        expect(expiry).toBeLessThanOrEqual((cue.kind === "particle" ? received : after) + 2000);
        return cue;
      });
      expect(delivered, JSON.stringify(delivered)).toHaveLength(6);
      expect(delivered).toEqual(
        expect.arrayContaining([
          ...["footstep", "splash"].map((kind) => ({
            ...keeper("15000"),
            kind,
            reference: "movement.started",
            sourceEventId: start,
            dedupeKey: `${start}:${kind}`,
          })),
          ...["cue-walk:event:2", "cue-walk:event:3"].map((sourceEventId) => ({
            ...keeper("15100"),
            kind: "footstep",
            reference: "movement.region-exited",
            sourceEventId,
            dedupeKey: `${sourceEventId}:footstep`,
          })),
          {
            ...keeper("15100"),
            kind: "animation_transition",
            reference: "movement.completed",
            sourceEventId: arrival,
            dedupeKey: `${arrival}:animation_transition`,
          },
          {
            objectId: "fixture.cedar",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["22000", "20000"] },
            kind: "particle",
            reference: "weather.changed",
            sourceEventId: weather,
            dedupeKey: `${weather}:particle`,
          },
        ]),
      );
    } finally {
      socket.close(1000, "finished");
    }
  });
});
