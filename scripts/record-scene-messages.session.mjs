// `pnpm record:scene-messages` (issue 595): records the text frames a scene client receives from
// the native runtime, for the scene client tests that replay them with no server
// (packages/client/test/recorded-scene.journey.contract.test.ts). It reuses the runtime harness
// (apps/runtime/test/world-owner/native-harness.ts) on the `fixture` pack, as
// apps/runtime/test/scene-delivery.postgres.test.ts does, and writes
// packages/client/test/fixtures/scene-messages.json.
import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { advanceCommand, truthOf } from "../apps/runtime/test/world-fixture.ts";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../apps/runtime/test/world-owner/native-harness.ts";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
} from "../packages/contracts/src/index.ts";

const SESSION = "scripts/record-scene-messages.session.mjs";
const PACK = "fixture";
const OUTPUT = new URL("../packages/client/test/fixtures/scene-messages.json", import.meta.url);

/** The frames one socket receives, taken in order up to and including the first that matches. */
function recorder(socket) {
  const frames = [];
  let waiting;
  socket.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") throw new Error("expected text scene frame");
    frames.push(data);
    waiting?.();
  });
  return async (matches) => {
    for (;;) {
      const index = frames.findIndex((frame) => matches(JSON.parse(frame)));
      if (index >= 0) return frames.splice(0, index + 1);
      await new Promise((resolve) => {
        waiting = resolve;
      });
    }
  };
}

it("records scene messages", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(SESSION, PACK, {
      vitestConfig: "scripts/record-scene-messages.vitest.config.ts",
      timeoutMs: 240_000,
      prepare: (fixture) =>
        truthOf(fixture)(
          "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
        ),
    });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const route = `/v1/projection?${new URLSearchParams(owner.scope)}`;
    /** The reader's token exchanged for a connection ticket to the scope, as a client does. */
    const carrier = async () => {
      const exchanged = await owner.request(CONNECTION_TICKET_ROUTE, owner.scope);
      const { ticket } = decodeConnectionTicket(exchanged.body);
      return { "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${SCENE_TICKET_PREFIX}${ticket}` };
    };
    const revision = async () =>
      BigInt(await owner.sql("SELECT revision::text FROM clockgrove.partition_states"));
    const commit = async (id) => {
      const time = BigInt(
        await owner.sql("SELECT simulation_time::text FROM clockgrove.partition_states"),
      );
      const command = advanceCommand(owner.world, id, time + 120_000n, null);
      expect((await owner.submit(command)).status).toBe(200);
    };
    /** Opens a socket, sends one resume and records the frames up to the projection at `head`. */
    const connect = async (lastAppliedRevision) => {
      const upgraded = await owner.upgrade(route, await carrier());
      expect(upgraded.status).toBe(101);
      const socket = upgraded.webSocket;
      if (socket === null) throw new Error("native scene socket missing");
      const take = recorder(socket);
      socket.accept();
      const resume = encodeSceneConnectionControl({
        protocolVersion: 1,
        type: "resume",
        lastAppliedRevision,
      });
      socket.send(resume);
      const head = String(await revision());
      const frames = await take((frame) => frame.projectionRevision === head);
      return { socket, take, resume, frames };
    };
    const connected = await connect(null);
    await commit("recorded-first");
    const committed = String(await revision());
    const patch = await connected.take((frame) => frame.projectionRevision === committed);
    connected.socket.close();
    await commit("recorded-second");
    const resumed = await connect(BigInt(committed));
    resumed.socket.close();
    const head = await connect(null);
    head.socket.close();
    const recording = {
      source: `pnpm record:scene-messages (${SESSION}, pack ${PACK})`,
      connected: { resume: connected.resume, frames: connected.frames, patch },
      resumed: { resume: resumed.resume, frames: resumed.frames },
      head: { resume: head.resume, frames: head.frames },
    };
    await writeFile(OUTPUT, `${JSON.stringify(recording, null, 2)}\n`);
  });
});
