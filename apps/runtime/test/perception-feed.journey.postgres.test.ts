import { decodeCanonicalNode } from "@clockgrove/application";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeEntitySelection,
  decodeObserverSceneMessage,
  decodeRecordedWhy,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  type SceneClientControl,
  type ScenePerception,
  type SceneSpaceDescription,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("shows a keeper's drop, resumes in order and remembers visitor strikes heard through the lighthouse", async () => {
  await runNativeWorldOwnerJourney("fixture+perceptions", async (owner) => {
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe');
      INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
        SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
    const nextDoor = "outsider-session-token";
    const sockets: { close(): void }[] = [];
    const open = async (credential?: string, lastPerceptionCursor?: string) => {
      const exchanged = await owner.request(CONNECTION_TICKET_ROUTE, owner.scope, credential);
      const { ticket } = decodeConnectionTicket(exchanged.body);
      const url = new URL("/v1/projection", (await owner.origin()).replace(/^http/u, "ws"));
      url.search = new URLSearchParams(owner.scope).toString();
      const socket = new WebSocket(url, [SCENE_PROTOCOL, `${SCENE_TICKET_PREFIX}${ticket}`]);
      sockets.push(socket);
      const send = (control: SceneClientControl) =>
        socket.send(encodeSceneConnectionControl(control));
      const perceptions: ScenePerception[] = [];
      let room: SceneSpaceDescription | undefined;
      socket.addEventListener("open", () =>
        send({
          protocolVersion: 1,
          type: "resume",
          lastAppliedRevision: null,
          ...(lastPerceptionCursor ? { lastPerceptionCursor } : {}),
        }),
      );
      socket.addEventListener("message", ({ data }) => {
        const wire = JSON.parse(String(data));
        if (wire.lane) {
          const frame = decodeObserverSceneMessage(wire);
          if (frame.type === "cue" || frame.projectionRevision === undefined) return;
          send({
            protocolVersion: 1,
            type: "ack",
            revision: frame.projectionRevision,
            connectionVersion: 1,
          });
          if (frame.type === "snapshot") send({ protocolVersion: 1, type: "describe_space" });
          return;
        }
        const frame = decodeSceneServerControl(wire);
        if (frame.type === "space_description") room = frame;
        else if (frame.type === "perception") {
          perceptions.push(frame);
          send({ protocolVersion: 1, type: "perception_ack", cursor: frame.cursor });
        } else expect(frame.type).toBe("recovery");
      });
      await expect.poll(() => room).toBeDefined();
      return { socket, perceptions, room };
    };
    const submit = async (
      key: string,
      type: string,
      fields: object,
      credential?: string,
      sound = false,
    ) => {
      const physical = type.startsWith("containment.");
      const revision = physical
        ? BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"))
        : null;
      const command = advanceCommand(owner.world, key, 0n, revision);
      const result = await owner.submit(
        {
          ...command,
          type,
          ...(physical
            ? { attribution: { ...command.attribution, effectiveActorId: "beacon.master" } }
            : {}),
          payload: { schemaVersion: 1, ...fields },
        },
        sound ? { effect: "sound" } : {},
        credential,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    };
    const contents = { objectId: "beacon.hammer", containerId: "beacon.master" };
    try {
      const caretaker = await open();
      const gallery = {
        spaceId: "beacon.gallery",
        name: "Chart gallery",
        description: "A brass rail holds old charts flat against the sea breeze.",
        exits: [
          { name: "south", to: "beacon.hall" },
          { name: "up", to: "beacon.tower" },
        ],
        entities: [
          {
            id: "beacon.pilot",
            name: "Pilot",
            description: "A harbor pilot with a folded tide table.",
            visibleState: [],
          },
        ],
      };
      expect(caretaker.room).toMatchObject(gallery);
      caretaker.socket.close();
      await submit("local", "visitor.join", {});
      await submit("other", "visitor.join", {}, nextDoor);
      await submit("north", "visitor.move", { exit: "north" }, nextDoor);
      const local = await open();
      expect(local.room).toMatchObject({
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        description: "Wet coats hang beside the iron stairs. A blue door opens onto the gallery.",
        exits: [
          { name: "north", to: "beacon.gallery" },
          { name: "east", to: "beacon.store" },
        ],
        entities: expect.arrayContaining([
          {
            id: "beacon.hammer",
            name: "Hammer",
            description: "A claw hammer with a worn ash handle.",
            visibleState: [],
          },
        ]),
      });
      await submit("take", "containment.put", contents);
      await expect
        .poll(() => local.perceptions.map((p) => p.description))
        .toEqual(["containment.put: Hammer, Keeper."]);
      const adjacent = await open(nextDoor);
      expect(adjacent.room).toMatchObject(gallery);
      await submit("drop", "containment.remove", contents, undefined, true);
      const common = {
        protocolVersion: 1,
        type: "perception",
        resolverVersion: "clockgrove-audience-resolver@3",
        simulationTime: 100000n,
        cursor: expect.any(String),
      };
      const drop = "Keeper drops Hammer. A claw hammer with a worn ash handle.";
      await expect
        .poll(() => local.perceptions.slice(1))
        .toEqual([
          {
            ...common,
            spaceId: "beacon.hall",
            modality: "sight",
            detailLevel: "full",
            reasonCode: "space-contents",
            actorId: "beacon.hammer",
            targetId: "beacon.master",
            description: `${drop} You hear a sound.`,
          },
        ]);
      await expect
        .poll(() => adjacent.perceptions)
        .toEqual([
          {
            ...common,
            spaceId: "beacon.gallery",
            modality: "sound",
            detailLevel: "reduced",
            reasonCode: "nearby-peer",
            description: "You hear an indistinct noise.",
          },
        ]);
      local.socket.close();
      await submit("take-again", "containment.put", contents);
      await submit("drop-again", "containment.remove", contents);
      const resumed = await open(undefined, local.perceptions[1]!.cursor);
      await expect
        .poll(() => resumed.perceptions.map((p) => p.description))
        .toEqual(["containment.put: Hammer, Keeper.", drop]);
      await submit("take-for-transfer", "containment.put", contents);
      await submit(
        "transfer",
        "containment.transfer",
        {
          objectId: contents.objectId,
          fromContainerId: contents.containerId,
          toContainerId: "beacon.chest",
        },
        undefined,
        true,
      );
      const ending = "… You hear a sound.";
      await expect
        .poll(() => resumed.perceptions[3]?.description)
        .toEqual("A".repeat(4096 - ending.length) + ending);
      await strikeWithHammer(owner, resumed.perceptions, adjacent.perceptions);
    } finally {
      for (const socket of sockets) socket.close();
    }
  });
});

async function strikeWithHammer(
  owner: NativeWorldOwner,
  perceptions: ScenePerception[],
  adjacent: ScenePerception[],
) {
  const toolId = "beacon.hammer";
  const desk = "beacon.desk";
  const glass = "beacon.glass";
  const issue = async (key: string, type: string, fields: object, status = 200) => {
    const revision = BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
    const result = await owner.submit({
      ...advanceCommand(owner.world, key, 0n, revision),
      type,
      payload: { schemaVersion: 1, ...fields },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(status);
    return decodeCanonicalNode(result.body);
  };
  const refuse = async (targetId: string, code: string, reason: string, use = "strike") => {
    expect(await issue(code, "visitor.use", { toolId, targetId, use }, 409)).toMatchObject({
      value: { refusal: { code, reason } },
      events: [],
    });
  };
  await refuse(desk, "tool-unreachable", "You need to carry the tool or have it within reach.");
  await issue("retrieve", "visitor.mobility", {
    action: { kind: "removeFromContainer", objectId: toolId, containerId: "beacon.chest" },
  });
  await issue("set-down", "visitor.mobility", { action: { kind: "drop", objectId: toolId } });
  await refuse("beacon.chair", "policy-denied", "Visitors may not use the target that way.");
  await refuse("beacon.chest", "target-unsupported", "The target does not support that use.");
  await refuse(desk, "unknown-use", "That use is not supported.", "polish");
  const strike = async (key: string, targetId: string, condition: object) => {
    const fields = { toolId, targetId, use: "strike" };
    const eventId = `${key}:event:0`;
    const before = perceptions.length;
    const remote = adjacent.length;
    expect(await issue(key, "visitor.use", fields)).toMatchObject({
      events: [
        {
          type: "visitor.use",
          eventId,
          attribution: { personaId: "persona-runtime" },
          payload: { ...fields, condition },
        },
      ],
    });
    await expect
      .poll(() => perceptions.slice(before))
      .toMatchObject([
        {
          modality: "sound",
          detailLevel: "full",
          reasonCode: "space-contents",
          description: "You hear a sound.",
        },
      ]);
    await expect
      .poll(() => adjacent.slice(remote))
      .toMatchObject([
        {
          modality: "sound",
          detailLevel: "reduced",
          reasonCode: "nearby-peer",
          description: "You hear an indistinct noise.",
        },
      ]);
    const target = await owner.request("/v1/runtime/entity", {
      version: 1,
      ...owner.scope,
      objectId: targetId,
    });
    expect(target.status, JSON.stringify(target.body)).toBe(200);
    const uses = decodeEntitySelection(target.body).history.actions.filter(
      (action) => action.type === "visitor.use",
    );
    expect(uses.map((action) => action.eventId)).toEqual([eventId]);
    const why = await owner.request("/v1/runtime/why", {
      version: 1,
      ...owner.scope,
      eventId: uses[0]?.eventId,
    });
    expect(why.status, JSON.stringify(why.body)).toBe(200);
    expect(decodeRecordedWhy(why.body).visitorUse).toEqual({ eventId, ...fields });
  };
  await strike("dent", desk, { mark: 3 });
  await issue("carry-tool", "visitor.mobility", { action: { kind: "pickup", objectId: toolId } });
  await strike("shatter", glass, { mark: 3, broken: true });
  const settled = await owner.request(
    `/scene/perception-passes?${new URLSearchParams(owner.scope)}`,
    null,
  );
  expect(settled.status).toBe(200);
  expect(
    await owner.sql(`SELECT p.payload->>'modality' || '|' || (p.payload#>>'{perceived,targetId}')
    FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e
      ON e.actor_id=p.actor_id AND e.event_type='EpisodeRecorded' AND e.payload->'perceptionIds' ? p.event_id
    WHERE p.actor_id='beacon.master' AND p.event_type='PerceptionRecorded'
      AND p.payload->>'sourceEventType'='visitor.use' ORDER BY p.payload->>'sourceEventId'`),
  ).toBe("sound|beacon.desk\nsound|beacon.glass");
  const look = await owner.request("/v1/runtime/visitors/look", { version: 1, ...owner.scope });
  expect(look.body).toMatchObject({
    entities: expect.arrayContaining([
      {
        id: desk,
        name: "Desk",
        description: "A chart desk bolted to the floor. It bears a deep mark.",
      },
      {
        id: glass,
        name: "Glass",
        description: "A clear drinking glass. It bears a deep mark. It is broken.",
      },
    ]),
  });
  await expectHistoryReplayInert(owner);
}
