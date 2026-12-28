// test-tier: 1
// test-seconds: 6.3
// test-claim: Committed movement, declared effects and weather produce positioned transient cues
//   once on a native scene socket
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeObserverSceneMessage,
  decodeSceneConnectionAttachment,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  type ScenePerception,
  type SceneSpaceDescription,
  type SceneTransientCue,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { collectSceneCues, type SceneCueHint } from "../src/scene-cues.js";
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
      "fixture/reference+footsteps",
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
    const query = new URLSearchParams(owner.scope);
    url.search = query.toString();
    url.searchParams.set("selection", "fixture.acorn");
    const socket = new WebSocket(url, [SCENE_PROTOCOL, `${SCENE_TICKET_PREFIX}${ticket}`]);
    const frames: string[] = [];
    socket.addEventListener("close", ({ code, reason }) => frames.push(`closed ${code} ${reason}`));
    const cues: SceneTransientCue[] = [];
    const perceptions: ScenePerception[] = [];
    let room: SceneSpaceDescription | undefined;
    // Perception acknowledgements wait here while it is defined.
    let held: string[] | undefined;
    socket.addEventListener("message", ({ data }) => {
      const wire = JSON.parse(String(data));
      frames.push(wire.type === "cue" ? wire.payload.dedupeKey : wire.type);
      if (wire.type === "recovery") return;
      if (wire.type === "space_description") {
        const record = decodeSceneServerControl(wire);
        if (record.type !== "space_description") throw new Error("expected a room");
        room = record;
        return;
      }
      if (wire.type === "perception") {
        const record = decodeSceneServerControl(wire);
        if (record.type !== "perception") throw new Error("expected a perception");
        perceptions.push(record);
        const ack = encodeSceneConnectionControl({
          protocolVersion: 1,
          type: "perception_ack",
          cursor: record.cursor,
        });
        if (held) held.push(ack);
        else socket.send(ack);
        return;
      }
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
      const interaction = advanceCommand(owner.world, "cue-scratch", 0n, await revision());
      held = [];
      const scratching = await owner.submit(
        {
          ...interaction,
          type: "surface.interact",
          attribution: { ...interaction.attribution, effectiveActorId: "fixture.keeper" },
          payload: {
            schemaVersion: 1,
            actorId: "fixture.keeper",
            zoneId: "cedar-bark",
            interactionId: "scratch",
            intensity: 10000,
            point: { u: 3000, v: 7000 },
          },
        },
        { effect: "sound" },
      );
      expect(scratching.status, JSON.stringify(scratching.body)).toBe(200);
      // Lose the in-memory ledger before the turn carrying the movement cues.
      const scratched = await revision();
      await expect
        .poll(async () => {
          const rows: unknown = await (await owner.upgrade(`/scene/attachments?${query}`)).json();
          if (!Array.isArray(rows)) throw new Error("expected native attachments");
          return decodeSceneConnectionAttachment(rows[0]).acknowledgedRevision;
        })
        .toBe(scratched);
      await expect.poll(() => held).toHaveLength(1);
      expect((await owner.request(`/scene/reset?${query}`, null)).body).toEqual({ reset: true });
      // The scratch's complete page is acknowledged only after the memory loss. That starts no
      // delivery, which the walk's fanout would find pending, dropping the walk's cues.
      for (const ack of held ?? []) socket.send(ack);
      held = undefined;
      const restored = frames.length;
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
      expect(frames[restored], JSON.stringify(frames.slice(restored))).toBe("patch");
      const after = owner.clock.now();
      const scratch = await eventId("cue-scratch", "surface.interacted");
      expect(cues.shift()).toMatchObject({
        kind: "sound",
        reference: "surface.interacted",
        sourceEventId: scratch,
        dedupeKey: `${scratch}:sound`,
        objectId: "fixture.keeper",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["15000", "8000"] },
      });
      const replay = await owner.submit(walk, effect);
      expect(replay.status, JSON.stringify(replay.body)).toBe(200);

      // The next commit's cue fences the replay on the same ordered socket.
      const setRain = async (id: string, rainIntensity: number, effect: string) => {
        const rain = await owner.submit(
          {
            ...advanceCommand(owner.world, id, 0n, await revision()),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity },
          },
          { effect },
        );
        expect(rain.status, JSON.stringify(rain.body)).toBe(200);
        return eventId(id, "weather.changed");
      };
      const weather = await setRain("cue-rain", 7000, "sound");
      const dry = await setRain("cue-dry", 0, "particle");
      await expect.poll(() => cues.at(-1)?.sourceEventId).toBe(dry);
      const received = owner.clock.now();
      await expect
        .poll(() => perceptions)
        .toContainEqual(
          expect.objectContaining({
            modality: "sight",
            detailLevel: "full",
            reasonCode: "space-contents",
            description: "movement.completed: Someone. You see movement.",
          }),
        );
      const start = await eventId("cue-walk", "movement.started");
      const arrival = await eventId("cue-walk", "movement.completed");
      const keeper = (x: string) => ({
        objectId: "fixture.keeper",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [x, "8000"] },
      });
      expect(cues, JSON.stringify(cues)).toHaveLength(8);
      const delivered = cues.map(({ expiresAt, ...cue }) => {
        const expiry = Date.parse(expiresAt);
        expect(expiry, JSON.stringify(cue)).toBeGreaterThanOrEqual(
          (cue.reference === "weather.changed" ? after : before) + 2000,
        );
        expect(expiry, JSON.stringify(cue)).toBeLessThanOrEqual(
          (cue.reference === "weather.changed" ? received : after) + 2000,
        );
        return cue;
      });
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
          ...[
            [weather, "particle"],
            [weather, "sound"],
            [dry, "particle"],
          ].map(([sourceEventId, kind]) => ({
            objectId: "fixture.cedar",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["22000", "20000"] },
            kind,
            reference: "weather.changed",
            sourceEventId,
            dedupeKey: `${sourceEventId}:${kind}`,
          })),
        ]),
      );

      const closed = await owner.submit(
        {
          ...advanceCommand(owner.world, "cue-close", 0n, await revision()),
          type: "portal.close",
          payload: { schemaVersion: 1, portalId: "fixture.fence-gate" },
        },
        { effect: "sound" },
      );
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      const create = {
        ...advanceCommand(owner.world, "cue-create", 0n, await revision()),
        type: "object.create",
        payload: {
          schemaVersion: 1,
          object: {
            objectId: "fixture.acorn",
            archetypeId: "fixture.food-source-kind@1",
            resource: { kind: "food", quantity: 0 },
            spatial: {
              spaceId: "fixture.neighborhood",
              pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [15000n, 8000n] },
            },
          },
        },
      };
      // The selected object becomes visible on its creation, forcing a projection snapshot.
      await expect.poll(() => cues.at(-1)?.reference).toBe("portal.closed");
      const snapshots = () => frames.filter((type) => type === "snapshot").length;
      const beforeCreation = snapshots();
      const created = await owner.submit(create, effect);
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      await expect.poll(snapshots).toBe(beforeCreation + 1);
      await expect
        .poll(() => perceptions)
        .toContainEqual(
          expect.objectContaining({
            detailLevel: "full",
            targetId: "fixture.acorn",
          }),
        );

      const at = BigInt(await owner.sql("SELECT simulation_time FROM clockgrove.partition_states"));
      const beforeRoute = perceptions.length;
      const route = await owner.submit({
        ...advanceCommand(owner.world, "cue-route", 0n, await revision()),
        type: "movement.start",
        payload: {
          ...walk.payload,
          objectId: "fixture.acorn",
          destination: {
            kind: "pose",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [22000n, 8000n] },
          },
          observeUntil: at,
        },
      });
      expect(route.status, JSON.stringify(route.body)).toBe(200);
      // Enter the garden at x=20000, then stop at x=21000 in the same later commit.
      const stop = await owner.submit({
        ...advanceCommand(owner.world, "cue-stop", 0n, await revision()),
        type: "movement.interrupt",
        payload: { schemaVersion: 1, objectId: "fixture.acorn", at: at + 6000n },
      });
      expect(stop.status, JSON.stringify(stop.body)).toBe(200);
      const crossing = await eventId("cue-stop", "movement.region-entered");
      await expect.poll(() => cues.at(-1)?.sourceEventId).toBe(crossing);
      expect(cues.slice(delivered.length)).toMatchObject([
        {
          kind: "sound",
          objectId: "fixture.fence-gate",
          sourceEventId: await eventId("cue-close", "portal.closed"),
          pose: { coordinates: ["27000", "15000"] },
        },
        {
          kind: "splash",
          objectId: "fixture.acorn",
          sourceEventId: await eventId("cue-create", "object.created"),
          pose: { coordinates: ["15000", "8000"] },
        },
        {
          objectId: "fixture.acorn",
          pose: { coordinates: ["15000", "8000"] },
          kind: "footstep",
          reference: "movement.started",
        },
        {
          objectId: "fixture.acorn",
          pose: { coordinates: ["20000", "8000"] },
          kind: "footstep",
          sourceEventId: crossing,
        },
      ]);
      // Recollect the committed creation after the move. Even before projection, its
      // hint must carry the original coordinates regardless of socket scheduling.
      const hints: SceneCueHint[] = [];
      const creation = JSON.parse(
        await owner.sql(
          `SELECT json_build_object('eventId', event_id, 'commandId', command_id,
          'privacyClass', privacy_class, 'type', event_type, 'payload', payload)
          FROM clockgrove.events WHERE command_id='cue-create' AND event_type='object.created'`,
        ),
      );
      collectSceneCues(hints, 1, [creation], { command: create, effect: "splash" });
      expect(hints[0]?.pose).toEqual({
        frameId: "frame-grove",
        frameVersion: 1,
        coordinates: ["15000", "8000"],
      });

      const funded = await owner.submit({
        ...advanceCommand(owner.world, "cue-fund", 0n, await revision()),
        type: "resource.transfer",
        payload: {
          schemaVersion: 1,
          fromObjectId: "fixture.household-food",
          toObjectId: "fixture.acorn",
          kind: "food",
          quantity: 1,
        },
      });
      expect(funded.status, JSON.stringify(funded.body)).toBe(200);
      const transfer = await owner.submit(
        {
          ...advanceCommand(owner.world, "cue-transfer", 0n, await revision()),
          type: "resource.transfer",
          payload: {
            schemaVersion: 1,
            fromObjectId: "fixture.acorn",
            toObjectId: "fixture.snack-dish",
            kind: "food",
            quantity: 1,
          },
        },
        { effect: "sound" },
      );
      expect(transfer.status, JSON.stringify(transfer.body)).toBe(200);
      const sourceEventId = await eventId("cue-transfer", "resource.transferred");
      await expect
        .poll(() => cues.at(-1))
        .toMatchObject({
          kind: "sound",
          objectId: "fixture.acorn",
          reference: "resource.transferred",
          sourceEventId,
          dedupeKey: `${sourceEventId}:sound`,
          pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["21000", "8000"] },
        });
      socket.send(encodeSceneConnectionControl({ protocolVersion: 1, type: "describe_space" }));
      await expect
        .poll(() => room)
        .toMatchObject({
          spaceId: "fixture.neighborhood",
          name: "fixture.neighborhood",
          exits: [],
          entities: expect.arrayContaining([expect.objectContaining({ id: "fixture.keeper" })]),
        });
      // The start (15000, 8000) is audible. At the garden crossing (20000, 8000)
      // the footstep is past the 20000-unit sound range despite the retained origin.
      expect(
        perceptions
          .slice(beforeRoute)
          .filter((record) => record.description.includes("You hear footsteps."))
          .map((record) => record.description),
      ).toEqual(["movement.started: Someone. You hear footsteps."]);
    } finally {
      socket.close(1000, "finished");
    }
  });
});
