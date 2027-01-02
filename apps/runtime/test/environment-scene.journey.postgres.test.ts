// test-tier: 1
// test-seconds: 4
// test-claim: Delivers the pack's short day, light bands and independent weather cycle through
//   scene snapshots, patches and HTTP.
// test-reason: Exercises the native owner, PostgreSQL and a live scene socket.

import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeLivingScene,
  decodeObserverSceneMessage,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("delivers a pack's short day and independent weather cycle through the native scene", async () => {
  await runNativeWorldOwnerJourney("fixture+short-day", async (owner) => {
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe','runtime:world-command']",
    );
    const exchanged = await owner.request(CONNECTION_TICKET_ROUTE, owner.scope);
    const { ticket } = decodeConnectionTicket(exchanged.body);
    const { webSocket: socket } = await owner.upgrade(
      `/v1/projection?${new URLSearchParams(owner.scope)}`,
      {
        "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${SCENE_TICKET_PREFIX}${ticket}`,
      },
    );
    if (!socket) throw new Error("expected native scene socket");
    const frames = new ReadableStream<unknown>({
      start(controller) {
        socket.addEventListener("message", ({ data }) => {
          const frame = JSON.parse(data);
          if (frame.lane === "projection") controller.enqueue(frame);
        });
        socket.addEventListener("close", () => controller.close());
      },
    }).getReader();
    socket.accept();
    try {
      socket.send(
        encodeSceneConnectionControl({
          protocolVersion: 1,
          type: "resume",
          lastAppliedRevision: null,
        }),
      );
      // The pack starts at 100000 ms, on both a day and a weather cycle boundary.
      for (const [at, timeOfDayMs, phase, lightBand, rainIntensity, temperatureBand] of [
        [100000n, "0", "first-light", "rose", 0, "warm"],
        [109000n, "9000", "afterglow", "dim", 0, "warm"],
        [112000n, "12000", "afterglow", "dim", 4500, "cold"],
        [121000n, "1000", "first-light", "rose", 4500, "cold"],
      ] as const) {
        if (at !== 100000n) {
          const result = await owner.submit(
            advanceCommand(owner.world, `environment-${at}`, at, null),
          );
          expect(result.status, JSON.stringify(result.body)).toBe(200);
        }
        const frame = decodeObserverSceneMessage((await frames.read()).value);
        if (frame.lane !== "projection") throw new Error("expected scene projection");
        const weather = {
          rainIntensity,
          environment: { dayLengthMs: "20000", timeOfDayMs, phase, lightBand, temperatureBand },
        };
        expect(frame.type).toBe(at === 100000n ? "snapshot" : "patch");
        if (frame.type === "snapshot") {
          expect(frame.payload.weather).toEqual(weather);
        } else {
          expect(frame.payload.operations).toContainEqual({ op: "set_weather", weather });
        }
        socket.send(
          encodeSceneConnectionControl({
            protocolVersion: 1,
            type: "ack",
            revision: frame.type === "snapshot" ? frame.payload.revision : frame.payload.toRevision,
            connectionVersion: 1,
          }),
        );
        const scene = await owner.request("/v1/runtime/scene", { version: 1, ...owner.scope });
        expect(decodeLivingScene(scene.body).weather).toEqual(weather);
      }
    } finally {
      socket.close(1000, "journey complete");
    }
  });
});
