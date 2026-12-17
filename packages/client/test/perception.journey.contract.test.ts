import { expect, it } from "vitest";
import {
  ContractDecodeError,
  decodeSceneClientControl,
  decodeSceneServerControl,
  SceneProjectionClient,
  type SceneServerControl,
} from "../src/index.js";
import { scope } from "./convergence-fixture.js";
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
  for (const invalid of [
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
  await client.disconnect();
});
