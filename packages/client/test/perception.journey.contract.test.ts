import { encodeObserverSceneMessage } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  ContractDecodeError,
  decodeSceneClientControl,
  decodeSceneServerControl,
  SceneProjectionClient,
  type SceneServerControl,
} from "../src/index.js";
import { patch, resumeMessage, scope, snapshot } from "./convergence-fixture.js";
import { sceneSocket } from "./socket-fixture.js";

it("decodes perceptions and a room, resuming only accepted records independently of the projection", async () => {
  const first = sceneSocket();
  const second = sceneSocket();
  const records: SceneServerControl[] = [];
  let wire = first;
  const client = new SceneProjectionClient(
    scope,
    () => wire.socket,
    () => {},
    undefined,
    undefined,
    (frame) => {
      if (frame.type === "perception" && frame.cursor === "failed")
        throw new Error("caption unavailable");
      if (frame.type === "perception" && frame.cursor === "secondary")
        decodeSceneServerControl({ ...frame, protocolVersion: 2 });
      records.push(frame);
    },
  );
  expect(client.describeSpace()).toBe(false);
  await client.connect();
  first.socket.onopen?.();
  const full = {
    protocolVersion: 1,
    type: "perception",
    cursor: "one",
    resolverVersion: "clockgrove-audience-resolver@3",
    reasonCode: "space-contents",
    modality: "sight",
    simulationTime: "9007199254740993",
    spaceId: "zone",
    detailLevel: "full",
    actorId: "coin",
    targetId: "porter",
    description: "The porter drops a coin.",
  };
  first.deliver(JSON.stringify(full));
  expect(first.messages.at(-1)).toEqual({
    protocolVersion: 1,
    type: "perception_ack",
    cursor: "one",
  });
  expect(client.describeSpace()).toBe(true);
  expect(decodeSceneClientControl(first.messages.at(-1))).toEqual({
    protocolVersion: 1,
    type: "describe_space",
  });
  const room = {
    protocolVersion: 1,
    type: "space_description",
    spaceId: "zone",
    name: "Study",
    description: "A small study.",
    exits: [{ name: "North", to: "hall" }],
    entities: [{ id: "desk", name: "Desk", description: "Oak.", visibleState: ["Dented"] }],
  };
  first.deliver(JSON.stringify(room));
  const stale = first.socket.onmessage;
  wire = second;
  await client.connect();
  second.socket.onopen?.();
  expect(second.messages).toEqual([
    { protocolVersion: 1, type: "resume", lastAppliedRevision: null, lastPerceptionCursor: "one" },
  ]);
  stale?.({ data: JSON.stringify(full) });
  const gap = { protocolVersion: 1, type: "perception_gap" };
  second.deliver(JSON.stringify(gap));
  const reduced = {
    protocolVersion: 1,
    type: "perception",
    cursor: "two",
    resolverVersion: "clockgrove-audience-resolver@3",
    reasonCode: "nearby-peer",
    modality: "sound",
    simulationTime: "9007199254740994",
    spaceId: "hall",
    detailLevel: "reduced",
    description: "You hear an indistinct noise.",
  };
  second.deliver(JSON.stringify(reduced));
  expect(records).toEqual([
    { ...full, simulationTime: 9007199254740993n },
    room,
    gap,
    { ...reduced, simulationTime: 9007199254740994n },
  ]);
  const speech = { kind: "whisper", speakerPersonaId: "river", text: "Meet me at dusk." };
  for (const invalid of [
    { ...reduced, speech },
    { ...full, speech: { ...speech, recipientPersonaId: "ash" } },
    { ...full, speech: { ...speech, speakerPersonaId: "" } },
    { ...full, speech: { ...speech, kind: "shout" } },
    { ...full, speech: { ...speech, text: "  " } },
    { ...full, speech: { ...speech, text: "🌙".repeat(257) } },
    { ...reduced, actorId: "coin" },
    { ...reduced, targetId: "porter" },
    { ...full, description: " " },
    { ...room, entities: [{ ...room.entities[0], visibleState: [false] }] },
  ]) {
    expect(() => decodeSceneServerControl(invalid)).toThrow(ContractDecodeError);
  }
  second.deliver(JSON.stringify({ ...full, cursor: "failed" }));
  expect(second.messages.slice(1)).toEqual([
    { protocolVersion: 1, type: "perception_ack", cursor: "two" },
  ]);
  wire = sceneSocket();
  await client.connect();
  wire.socket.onopen?.();
  expect(wire.messages).toEqual([
    { protocolVersion: 1, type: "resume", lastAppliedRevision: null, lastPerceptionCursor: "two" },
  ]);
  wire.deliver(JSON.stringify({ ...full, cursor: "secondary" }));
  wire = sceneSocket();
  await client.connect();
  wire.socket.onopen?.();
  expect(wire.messages).toEqual([{ ...resumeMessage(null), lastPerceptionCursor: "two" }]);

  wire.deliver(encodeObserverSceneMessage(snapshot));
  wire.deliver(JSON.stringify(full));
  const audienceHash = "other-view";
  wire.deliver(
    encodeObserverSceneMessage({ ...patch, payload: { ...patch.payload, audienceHash } }),
  );
  expect(wire.messages.at(-1)).toEqual(resumeMessage(null));
  wire.deliver(
    encodeObserverSceneMessage({ ...snapshot, payload: { ...snapshot.payload, audienceHash } }),
  );
  wire = sceneSocket();
  await client.connect();
  wire.socket.onopen?.();
  expect(wire.messages).toEqual([resumeMessage(snapshot.payload.revision.toString())]);
  wire.deliver(
    JSON.stringify({
      ...reduced,
      cursor: "three",
      detailLevel: "full",
      reasonCode: "direct-target",
      resolverVersion: "visitor-speech@1",
      description: "A visitor whispers to you.",
      speech,
    }),
  );
  expect(records.at(-1)).toMatchObject({
    cursor: "three",
    description: "A visitor whispers to you.",
    speech: { kind: "whisper", speakerPersonaId: "river", text: "Meet me at dusk." },
  });
  expect(wire.messages.at(-1)).toEqual({
    protocolVersion: 1,
    type: "perception_ack",
    cursor: "three",
  });
  await client.disconnect();
});

it("requests visible actors and delivers live presence without acknowledging either", async () => {
  const wire = sceneSocket();
  const records: SceneServerControl[] = [];
  const client = new SceneProjectionClient(
    scope,
    () => wire.socket,
    () => {},
    undefined,
    undefined,
    undefined,
    (record) => records.push(record),
  );
  expect(client.whoIsHere()).toBe(false);
  await client.connect();
  wire.socket.onopen?.();
  expect(client.whoIsHere()).toBe(true);
  const request = { protocolVersion: 1, type: "who_is_here" };
  expect(wire.messages.at(-1)).toEqual(request);
  const visitor = { id: "guest", name: "Guest", kind: "visitor" };
  const roster = {
    protocolVersion: 1,
    type: "who_is_here_result",
    actors: [
      { ...visitor, status: "away", idleMs: 300000 },
      { id: "porter", name: "Porter", kind: "inhabitant" },
    ],
  };
  const back = { protocolVersion: 1, type: "presence", ...visitor, event: "back" };
  wire.deliver(JSON.stringify(roster));
  wire.deliver(JSON.stringify(back));
  expect(records).toEqual([roster, back]);
  expect(wire.messages.at(-1)).toEqual(request);
  await client.disconnect();
});
