// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: Visitors see a local drop, hear it through an exit, inspect their room, hear a strike
//   however late it is delivered and recover missed perceptions over authenticated scene sockets.
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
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
import { fixtureIssuer } from "./living-hall-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("resumes room speech, private whispers and drop sounds in order and traces damage from visitor strikes", async () => {
  await runNativeWorldOwnerJourney("fixture+perceptions", async (owner) => {
    const issuer = await fixtureIssuer();
    const twin = await issuer.mint("twin-subject", { expiresIn: 3600 });
    const guest = await issuer.mint("guest-subject", { expiresIn: 3600 });
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe');
      INSERT INTO clockgrove_management.principals VALUES ('principal-guest', NULL), ('principal-twin', NULL);
      INSERT INTO clockgrove_management.identity_links VALUES ('${issuer.issuer}', 'twin-subject', 'identity-twin', 'principal-twin', NULL), ('${issuer.issuer}', 'guest-subject', 'identity-guest', 'principal-guest', NULL);
      INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
        SELECT tenant_id,'principal-'||visitor FROM clockgrove.tenants, unnest(ARRAY['outsider','guest','twin']) visitor;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-'||visitor,'membership-'||visitor,CASE WHEN visitor='twin' THEN 'persona-guest' ELSE 'persona-'||visitor END,
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships, unnest(ARRAY['outsider','guest','twin']) visitor WHERE principal_id='principal-runtime'`);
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
      status = 200,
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
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      if ("text" in fields) expect(JSON.stringify(result.body)).not.toContain(fields.text);
      return decodeCanonicalNode(result.body);
    };
    const contents = { objectId: "beacon.hammer", containerId: "beacon.master" };
    try {
      const caretaker = await open();
      const gallery = {
        spaceId: "beacon.gallery",
        name: "Chart gallery",
        description: "A brass rail holds old charts flat against the sea breeze.",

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
      expect(caretaker.room?.exits).toEqual([{ name: "south" }, { name: "up" }]);
      caretaker.socket.close();
      await submit("local", "visitor.join", {});
      await submit("guest", "visitor.join", {}, guest);
      await submit("twin", "visitor.join", {}, twin);
      await submit("other", "visitor.join", {}, nextDoor);
      await submit("north", "visitor.move", { exit: "north" }, nextDoor);
      const local = await open();
      expect(local.room?.exits).toEqual([{ name: "north" }, { name: "east" }]);
      expect(local.room).toMatchObject({
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        description: "Wet coats hang beside the iron stairs. A blue door opens onto the gallery.",

        entities: expect.arrayContaining([
          {
            id: "beacon.hammer",
            name: "Hammer",
            description: "A claw hammer with a worn ash handle.",
            visibleState: [],
          },
        ]),
      });
      const listener = await open(guest);
      const samePersona = await open(twin);
      await submit("take", "containment.put", contents);
      await expect
        .poll(() => local.perceptions.map((p) => p.description))
        .toEqual(["Hammer does something with Keeper."]);
      await expect
        .poll(() => samePersona.perceptions[0]?.description)
        .toBe("Hammer does something with Keeper.");
      samePersona.socket.close();
      const adjacent = await open(nextDoor);
      expect(adjacent.room).toMatchObject(gallery);
      expect(adjacent.room?.exits).toEqual([{ name: "south", to: "beacon.hall" }, { name: "up" }]);
      const say = { kind: "say", speakerPersonaId: "persona-runtime", text: "“West” <&>  east?" };
      const emote = {
        kind: "emote",
        speakerPersonaId: "persona-guest",
        text: "points to the stairs",
      };
      const whisper = {
        kind: "whisper",
        speakerPersonaId: "persona-runtime",
        text: "Only you know.",
      };
      await submit("say", "visitor.say", { text: say.text });
      await submit("emote", "visitor.emote", { text: emote.text }, guest);
      const addressed = {
        text: whisper.text,
        recipient: { kind: "persona", personaId: "persona-guest" },
      };
      expect(
        await submit("ambiguous", "visitor.whisper", addressed, undefined, false, 409),
      ).toMatchObject({ value: { refusal: { code: "absent" } } });
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-command')
        WHERE principal_id='principal-twin'`);
      for (const { perceptions } of [local, listener])
        await expect.poll(() => perceptions).toHaveLength(3);
      // The whisper's own delivery waits here and reads only once the drop has committed too, so it
      // is the one that reaches the drop: the drop's sound must be there all the same.
      const query = new URLSearchParams(owner.scope);
      await owner.request(`/scene/hold?${query}&authorization`, null);
      const receipt = await submit("whisper", "visitor.whisper", addressed);
      await expect
        .poll(async () => (await owner.request(`/scene/held?${query}`, null)).body)
        .toEqual({ held: true });
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-command')
        WHERE principal_id='principal-twin'`);
      expect(receipt).toHaveProperty("events.0.payload", { kind: "whisper" });

      const journal = await owner.sql(`SELECT jsonb_agg(jsonb_build_array(
        principal_id, attribution->>'worldMembershipId', attribution->>'personaId',
        payload->>'kind', payload->>'spaceId', payload->>'text', payload->'witnesses', payload->>'recipientPrincipalId',
        payload->>'recipientWorldMembershipId', payload->>'recipientPersonaId'
        ) ORDER BY partition_sequence) FROM clockgrove.events WHERE event_type='VisitorSpeech'`);
      const readerIdentity = ["principal-runtime", "membership-runtime", "persona-runtime"];
      const guestIdentity = ["principal-guest", "membership-guest", "persona-guest"];
      expect(JSON.parse(journal)).toEqual([
        [...readerIdentity, "say", "beacon.hall", say.text, ["beacon.master"], null, null, null],
        [...guestIdentity, "emote", "beacon.hall", emote.text, ["beacon.master"], null, null, null],
        [...readerIdentity, "whisper", "beacon.hall", whisper.text, [], ...guestIdentity],
      ]);
      await submit("drop", "containment.remove", contents, undefined, true);
      await owner.request(`/scene/release?${query}`, null);
      const common = {
        protocolVersion: 1,
        type: "perception",
        resolverVersion: "clockgrove-audience-resolver@3",
        simulationTime: 100000n,
        cursor: expect.any(String),
      };
      const drop = "Keeper drops Hammer. A claw hammer with a worn ash handle.";
      const spoken = { detailLevel: "full", spaceId: "beacon.hall", modality: "sound" };
      const publicFrames = [
        { ...spoken, speech: say, description: "A visitor speaks." },
        { ...spoken, modality: "sight", speech: emote, description: "A visitor gestures." },
      ];
      await expect.poll(() => local.perceptions.slice(1, 3)).toMatchObject(publicFrames);
      await expect
        .poll(() => local.perceptions.slice(3))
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
      await expect
        .poll(() => listener.perceptions)
        .toMatchObject([
          { description: "Hammer does something with Keeper." },
          ...publicFrames,
          { ...spoken, speech: whisper, description: "A visitor whispers to you." },
          { description: `${drop} You hear a sound.` },
        ]);
      for (const [live, credential] of [
        [listener, guest],
        [local, undefined],
      ] as const) {
        live.socket.close();
        const replay = await open(credential, live.perceptions[0]!.cursor);
        await expect.poll(() => replay.perceptions.at(-1)?.description).toBe(drop);
        expect(replay.perceptions.slice(0, -1)).toEqual(live.perceptions.slice(1, -1));
        replay.socket.close();
      }
      const twinReplay = await open(twin, samePersona.perceptions[0]!.cursor);
      await expect.poll(() => twinReplay.perceptions.at(-1)?.description).toBe(drop);
      expect(twinReplay.perceptions.slice(0, -1)).toMatchObject([
        ...publicFrames,
        { ...spoken, modality: "sight", description: "A visitor whispers to A visitor." },
      ]);
      expect(twinReplay.perceptions[2]).not.toHaveProperty("speech");
      twinReplay.socket.close();
      const mute = await owner.request(
        "/v1/runtime/visitors/mutes",
        {
          scope: { version: 1, ...owner.scope },
          personId: "persona-runtime",
          muted: true,
        },
        guest,
      );
      expect(mute.status, JSON.stringify(mute.body)).toBe(200);
      const quiet = await open(guest, listener.perceptions[0]!.cursor);
      await expect.poll(() => quiet.perceptions.at(-1)?.description).toBe(drop);
      expect(quiet.perceptions).toMatchObject([publicFrames[1], { description: drop }]);
      quiet.socket.close();
      await submit("take-again", "containment.put", contents);
      await submit("drop-again", "containment.remove", contents);
      const resumed = await open(undefined, local.perceptions[3]!.cursor);
      await expect
        .poll(() => resumed.perceptions.map((p) => p.description))
        .toEqual(["Hammer does something with Keeper.", drop]);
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
      // Next door heard both drops and the transfer; only the strikes follow there.
      await expect.poll(() => adjacent.perceptions).toHaveLength(3);
      const heard = resumed.perceptions.length;
      const nextDoorHeard = adjacent.perceptions.length;
      await strikeWithHammer(owner, resumed.perceptions, adjacent.perceptions);
      // Whoever catches up from the journal hears the strikes as those who were connected did.
      for (const [live, before, credential] of [
        [resumed, heard, undefined],
        [adjacent, nextDoorHeard, nextDoor],
      ] as const) {
        live.socket.close();
        const replay = await open(credential, live.perceptions[before - 1]!.cursor);
        await expect.poll(() => replay.perceptions).toEqual(live.perceptions.slice(before));
        expect(replay.perceptions).toHaveLength(2);
        replay.socket.close();
      }
      // The last hit removes its target. The guest can see the break, and a listener
      // beyond the door can still hear it. Neither receipt contains the journal delta.
      const here = await open(guest);
      const there = await open(nextDoor);
      await submit("muted-emote", "visitor.emote", { text: "sweeps the deck" });
      const action = { kind: "hit", toolId: "beacon.hammer", targetId: "beacon.desk" };
      for (const key of ["crack", "break"]) {
        const revision = BigInt(
          await owner.sql("SELECT revision FROM clockgrove.partition_states"),
        );
        if (key === "break") {
          const warning = await owner.submit({
            ...advanceCommand(owner.world, "warn", 0n, revision),
            type: "visitor.use",
            payload: { schemaVersion: 1, action },
          });
          expect(decodeCanonicalNode(warning.body)).toMatchObject({
            value: { refusal: { code: "confirmation-required" } },
            events: [],
          });
        }
        const answer = await owner.submit({
          ...advanceCommand(owner.world, key, 0n, revision),
          type: "visitor.use",
          payload: {
            schemaVersion: 1,
            action,
            ...(key === "break" && { confirmCommandId: "warn" }),
          },
        });
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        const { events } = decodeCanonicalNode(answer.body) as { events: { payload: unknown }[] };
        expect(events.map((event) => event.payload)).toEqual([
          { ...action, use: "hit", ...(key === "break" && { confirmed: true }) },
          ...(key === "break" ? [{}] : []),
        ]);
      }
      await expect
        .poll(() => here.perceptions.at(-1))
        .toMatchObject({
          modality: "sight",
          description: "Desk breaks into 2 boards and splinters.",
        });
      await expect
        .poll(() => there.perceptions.map((event) => event.modality))
        .toEqual(["sound", "sound"]);
      expect(here.perceptions.filter((event) => "speech" in event)).toEqual([]);
      await expectHistoryReplayInert(owner);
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
  const query = new URLSearchParams(owner.scope);
  const strike = async (key: string, targetId: string, condition: object, late = false) => {
    const fields = { toolId, targetId, use: "strike" };
    const eventId = `${key}:event:0`;
    const before = perceptions.length;
    const remote = adjacent.length;
    if (targetId === glass)
      expect(await issue("warning", "visitor.use", fields, 409)).toMatchObject({
        value: { refusal: { code: "confirmation-required" } },
      });
    if (late) await owner.request(`/scene/hold?${query}&authorization`, null);
    expect(
      await issue(key, "visitor.use", {
        ...fields,
        ...(targetId === glass && { confirmCommandId: "warning" }),
      }),
    ).toMatchObject({
      events: [
        {
          type: "visitor.use",
          eventId,
          attribution: { personaId: "persona-runtime" },
          payload: { ...fields, condition },
        },
      ],
    });
    if (late) {
      // Delivery starts again only once the strike's cue, which lives two seconds, has expired.
      await expect
        .poll(async () => (await owner.request(`/scene/held?${query}`, null)).body)
        .toEqual({ held: true });
      await owner.clock.advance(2_001);
      await owner.request(`/scene/release?${query}`, null);
    }
    await expect
      .poll(() => perceptions.slice(before))
      .toMatchObject([
        {
          modality: "sound",
          detailLevel: "full",
          reasonCode: "space-contents",
          description:
            targetId === glass ? "You hear a crash here." : "You hear a sharp blow here.",
        },
      ]);
    await expect
      .poll(() => adjacent.slice(remote))
      .toMatchObject([
        {
          modality: "sound",
          detailLevel: "reduced",
          reasonCode: "nearby-peer",
          description:
            targetId === glass
              ? "You hear a crash from the way “south”."
              : "You hear a sharp blow from the way “south”.",
        },
      ]);
  };
  await strike("dent", desk, { mark: 3 });
  await issue("carry-tool", "visitor.mobility", { action: { kind: "pickup", objectId: toolId } });
  await strike("shatter", glass, { mark: 3, broken: true }, true);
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
  const look = await owner.request("/v1/runtime/visitors/state", { version: 1, ...owner.scope });
  expect(look.body).toMatchObject({
    entities: expect.arrayContaining([
      {
        id: desk,
        damageEventId: "dent:event:0",
        name: "Desk",
        description: "A chart desk bolted to the floor. It bears a deep mark.",
      },
      {
        id: glass,
        damageEventId: "shatter:event:0",
        name: "Glass",
        description: "A clear drinking glass. It bears a deep mark. It is broken.",
      },
    ]),
  });
  const { entities } = look.body as { entities: { id: string; damageEventId?: string }[] };
  for (const targetId of [desk, glass]) {
    const eventId = entities.find((entity) => entity.id === targetId)?.damageEventId;
    const why = await owner.request("/v1/runtime/why", { version: 1, ...owner.scope, eventId });
    expect(why.status, JSON.stringify(why.body)).toBe(200);
    expect(decodeRecordedWhy(why.body).visitorUse).toEqual({
      eventId,
      toolId,
      targetId,
      ...(targetId === glass && { confirmed: true }),
      use: "strike",
    });
  }
  await expectHistoryReplayInert(owner);
}
