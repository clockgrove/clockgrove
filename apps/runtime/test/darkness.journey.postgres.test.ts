// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Two hosted visitors replay private discoveries and distinct hearing evidence for the
//   same light changes.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeObserverSceneMessage,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  type SceneClientControl,
  type SceneSpaceDescription,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodeWorldLook, worldTurnRecord } from "../../../packages/client/src/index.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
import { visitorSource } from "./visitor-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("replays personal discoveries and hearing evidence after shared light changes", async () => {
  // Two listeners, each with more than a full scene recovery window of changes in one act.
  const sounds = Array.from({ length: 129 }, () => "A low hum.");
  if (!isNativeWorldOwnerChild()) {
    const pack = await mkdtemp(join(tmpdir(), "darkness-"));
    try {
      const source = await visitorSource("dark", sounds.length);
      // The native harness observes the first space by ID. Put the hall before the gallery
      // so the authorized physical snapshot and the visitor's entry room coincide.
      const { spaces, actors, policies } = source.manifest;
      for (const entry of [...spaces, ...actors, ...policies]) {
        const bytes = source.resources[entry.path]!;
        const text = new TextDecoder().decode(bytes);
        const renamed = text.replaceAll('"beacon.gallery"', '"beacon.upper"');
        if (renamed === text) continue;
        if (entry.id === "beacon.gallery") entry.id = "beacon.upper";
        const resource = new TextEncoder().encode(renamed);
        source.resources[entry.path] = resource;
        entry.sha256 = await sha256Hex(resource);
      }
      source.manifest.expectedSeedProjectionHash =
        "fc72aff8a79b893b55d7ca400eecad7b8848705902dc86eeb98ed596b972b490";
      await writePack(pack, source);
      await runNativeWorldOwnerProcess("apps/runtime/test/darkness.journey.postgres.test.ts", pack);
    } finally {
      await rm(pack, { recursive: true, force: true });
    }
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const guest = "outsider-session-token";
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe');
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
      SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
    const look = async (credential?: string) => {
      const result = await owner.request(
        "/v1/runtime/visitors/state",
        { version: 1, ...owner.scope },
        credential,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const { command, news, ...view } = result.body as Record<string, unknown>;
      const player = credential === guest ? "outsider" : "runtime";
      expect(command).toEqual({
        version: 1,
        ...owner.scope,
        personaId: "persona-" + player,
        worldMembershipId: "membership-" + player,
        routingEpoch: "1",
        authorityEpoch: "1",
        partitionRevision: expect.stringMatching(/^\d+$/u),
      });
      expect(news).toEqual({
        version: 1,
        items: expect.any(Array),
        speech: expect.any(Array),
        perceived: expect.any(Array),
      });
      return view;
    };
    let acknowledgePage: (() => void) | undefined;
    const connect = async (credential?: string) => {
      const projections: string[] = [];
      const hearings: string[] = [];
      const exchanged = await owner.request(CONNECTION_TICKET_ROUTE, owner.scope, credential);
      const { ticket } = decodeConnectionTicket(exchanged.body);
      const url = new URL("/v1/projection", (await owner.origin()).replace(/^http/u, "ws"));
      url.search = new URLSearchParams(owner.scope).toString();
      const socket = new WebSocket(url, [SCENE_PROTOCOL, `${SCENE_TICKET_PREFIX}${ticket}`]);
      const send = (control: SceneClientControl) =>
        socket.send(encodeSceneConnectionControl(control));
      let room: SceneSpaceDescription | undefined;
      try {
        socket.addEventListener("open", () =>
          send({ protocolVersion: 1, type: "resume", lastAppliedRevision: null }),
        );
        socket.addEventListener("message", ({ data }) => {
          const wire = JSON.parse(String(data));
          if (wire.lane) {
            const frame = decodeObserverSceneMessage(wire);
            if (frame.type === "cue" || frame.projectionRevision === undefined) return;
            projections.push(String(data));
            send({
              protocolVersion: 1,
              type: "ack",
              revision: frame.projectionRevision,
              connectionVersion: 1,
            });
            if (frame.type === "snapshot") send({ protocolVersion: 1, type: "describe_space" });
            return;
          }
          const control = decodeSceneServerControl(wire);
          if (control.type === "space_description") room = control;
          if (control.type === "perception") {
            const acknowledge = () =>
              send({ protocolVersion: 1, type: "perception_ack", cursor: control.cursor });
            if (control.resolverVersion === "visitor-hearing@1") {
              hearings.push(control.description);
              if (credential === guest && hearings.length === 128) {
                acknowledgePage = acknowledge;
                return;
              }
            }
            acknowledge();
          }
        });
        await expect.poll(() => room).toBeDefined();
        return { socket, room, projections, hearings };
      } catch (error) {
        socket.close();
        throw error;
      }
    };
    const describe = async (credential?: string) => {
      const scene = await connect(credential);
      scene.socket.close();
      return scene.room;
    };
    const submit = async (
      key: string,
      type: string,
      fields: object,
      status = 200,
      revision: bigint | null = null,
      credential?: string,
    ) => {
      const result = await owner.submit(
        {
          ...advanceCommand(owner.world, key, 0n, revision),
          type: `visitor.${type}`,
          payload: { schemaVersion: 1, ...fields },
        },
        {},
        credential,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      return decodeCanonicalNode(result.body);
    };
    await submit("join", "join", {});
    await submit("guest-join", "join", {}, 200, null, guest);
    // The look names each sound by its description, never its id, and so does each change.
    const heardHere = sounds.map((sound) => ({ sound, text: sound, exit: "north", distanceM: 3 }));
    const described = (list: readonly object[]) =>
      list.map((change) => ({ ...change, sound: "A low hum.", exit: "north", distanceM: 3 }));
    const dark = {
      light: "dark",
      moves: 0,
      ok: true,
      introduction: {},
      spaceId: "beacon.hall",
      name: "Darkness",
      description: "It is too dark to see.",
      exits: [],
      entities: [],
      inventory: [],
      sounds,
      heard: heardHere,
      soundChanges: [],
      abilities: {
        body: "visitor",
        hands: 2,
        strength: "ordinary",
        reach: "ordinary",
        senses: ["sight", "touch", "smell", "hearing", "taste"],
        mends: [],
        needs: [],
      },
    };
    expect(await look()).toEqual(dark);
    const map = await owner.request("/v1/runtime/visitors/map", { version: 1, ...owner.scope });
    expect(map.body).toHaveProperty("places", [
      { spaceId: "beacon.hall", name: "Darkness", light: "dark", exits: [] },
    ]);
    expect(await submit("lost", "move", { exit: "north" }, 409)).toHaveProperty("value.refusal", {
      code: "too-dark",
      path: "payload",
      reason: "It is too dark to find that way.",
    });
    const pickup = (objectId: string) => ({ action: { kind: "pickup", objectId } });
    expect(await submit("guess", "mobility", pickup("Axe"), 409, 0n)).toHaveProperty(
      "value.refusal",
      {
        code: "unknown-target",
        path: "payload",
        reason: "Try listening or feeling around here.",
      },
    );
    const axe = { id: "visitor-object-9", name: "Axe" };
    const heard = await submit("hear", "sense", { action: { kind: "listen" } });
    expect(heard).toHaveProperty("value.found", [axe]);
    expect(heard).toHaveProperty("value.sounds", sounds);
    expect(await describe()).toMatchObject({
      name: "Darkness",
      description: "It is too dark to see.",
      exits: [],
      entities: [],
    });
    const target = "beacon.hammer";
    const ignite = () => submit("ignite", "sense", { action: { kind: "light", target } });
    const listener = await connect(guest);
    try {
      const hidden = /Axe|visitor-object-9|beacon\.axe/iu;
      expect(listener.projections[0]).not.toMatch(hidden);
      const lit = await ignite();
      const changes = (stopped: boolean, first: number) =>
        sounds.map((_, index) => {
          const cause = stopped ? "ignite" : "snuff";
          const subject = index ? `Tone ${index}` : "The hum";
          return {
            kind: stopped ? "sound-stopped" : "sound-returned",
            text: `${subject} ${stopped ? "stops" : "returns"}.`,
            cause,
            act: stopped ? "light" : "extinguish",
            eventId: `${cause}:event:${first + 2 * index}`,
          };
        });
      const stop = changes(true, 2);
      const silence = stop.map(({ text }) => text);
      await expect.poll(() => listener.hearings).toEqual(silence.slice(0, 128));
      // Lose the volatile delivery ledger between the full page and its acknowledgement.
      const query = new URLSearchParams(owner.scope);
      expect((await owner.request(`/scene/reset?${query}`, null)).body).toEqual({ reset: true });
      acknowledgePage!();
      await expect.poll(() => listener.hearings).toEqual(silence);
      expect(lit).toMatchObject({ events: [], value: { soundChanges: stop } });
      const view = await look();
      expect(view).toMatchObject({ name: "Lighthouse hall", sounds: [], soundChanges: stop });
      // The client SDK makes of the look what the world is sent of this turn: its own changes.
      const turn = { look: decodeWorldLook(view) };
      expect(turn.look.soundChanges).toStrictEqual(described(stop));
      expect(turn.look.light).toBe("illuminated");
      expect(turn.look.entities.find(({ id }) => id === target)?.lit).toBe(true);
      expect(worldTurnRecord(turn, { look: decodeWorldLook(dark) })).toMatchObject({
        place: { id: "beacon.hall", name: "Lighthouse hall" },
        heard: [],
        lines: stop.map(({ kind, text }) => ({
          text,
          change: { kind, sound: "A low hum.", exit: "north", distanceM: 3 },
        })),
      });
      expect(worldTurnRecord(turn, turn).lines).toEqual([]);
      expect(view).toHaveProperty(
        "entities",
        expect.arrayContaining([
          { ...axe, description: "A sharp axe with a red head." },
          {
            id: "visitor-group-7",
            name: "glasses",
            description: "A high-backed oak chair.",
          },
        ]),
      );
      const discovered = await connect();
      discovered.socket.close();
      const snapshot = decodeObserverSceneMessage(JSON.parse(discovered.projections[0]!));
      if (snapshot.type !== "snapshot") throw new Error("Expected the lit scene snapshot");
      expect(snapshot.payload.spaceId).toBe("beacon.hall");
      expect(discovered.projections[0]).not.toMatch(/beacon\.(axe|glass|chair)/u);
      expect(
        snapshot.payload.interactions.filter(
          ({ entityId }) => entityId === axe.id || entityId === "visitor-group-7",
        ),
        JSON.stringify({
          space: snapshot.payload.spaceId,
          ids: snapshot.payload.entities.map((e) => e.objectId),
          cards: snapshot.payload.interactions,
        }),
      ).toEqual(
        ["visitor-group-7", axe.id].map((entityId) => ({
          entityId,
          mode: "inspectable",
          actions: [
            { kind: "inspect", availability: "enabled" },
            { kind: "history", availability: "enabled" },
          ],
        })),
      );
      expect(discovered.room).toMatchObject({
        name: "Lighthouse hall",
        entities: expect.arrayContaining([expect.objectContaining(axe)]),
      });
      const guestRoom = await describe(guest);
      expect(guestRoom).toMatchObject({ name: "Lighthouse hall" });
      expect(JSON.stringify(guestRoom)).not.toMatch(/Axe|visitor-object-9|beacon\.axe/);
      const heardOnly = (list: typeof stop) =>
        list.map(({ kind, text }) => ({
          kind,
          text,
          eventId: expect.stringMatching(/^hearing:\d+$/),
        }));
      const guestStop = heardOnly(stop);
      const guestView = await look(guest);
      expect(guestView).toMatchObject({ name: "Lighthouse hall", soundChanges: guestStop });
      const guestTurn = {
        look: decodeWorldLook(guestView),
        perceived: silence.map((text) => ({ category: "hearing", text })),
      };
      expect(guestTurn.look.soundChanges).toStrictEqual(described(guestStop));
      expect(worldTurnRecord(guestTurn).lines).toEqual(
        stop.map(({ kind, text }) => ({
          text,
          change: { kind, sound: "A low hum.", exit: "north", distanceM: 3 },
        })),
      );
      expect(JSON.stringify(guestView)).not.toMatch(
        /Axe|visitor-object-9|beacon\.axe|persona-runtime/,
      );
      expect(await submit("group", "mobility", pickup("Chair"), 409, 0n)).toHaveProperty(
        "value.refusal",
        {
          code: "group",
          path: "payload",
          reason: "You cannot tell glasses apart in the light.",
        },
      );
      expect(await submit("take", "mobility", pickup(axe.id), 200, 0n)).toHaveProperty(
        "value.inventory",
        [axe.id],
      );
      const resume = changes(false, 2);
      expect(
        await submit("snuff", "sense", { action: { kind: "extinguish", target } }),
      ).toMatchObject({ events: [], value: { soundChanges: resume } });
      await expect
        .poll(() => listener.hearings)
        .toEqual([...silence, ...resume.map(({ text }) => text)]);
      const guestProjections = listener.projections.map((message) => {
        const wire = JSON.parse(message);
        const spatial = new Set<object>();
        const collect = (frame: { axes: object }) => {
          spatial.add(frame);
          spatial.add(frame.axes);
        };
        if (wire.type === "snapshot") wire.payload.frames.forEach(collect);
        else
          for (const op of wire.payload.operations) if (op.op === "upsert_frame") collect(op.frame);
        // The two spatial schema keys "axes" contain "Axe". Keep every value and other key.
        return JSON.stringify(wire, (_, value) => {
          if (!spatial.has(value)) return value;
          const { axes, ...rest } = value;
          return [rest, axes];
        });
      });
      expect(guestProjections.join("")).not.toMatch(hidden);
      expect(await ignite()).toEqual(lit);
      expect(await look()).toEqual({
        ...dark,
        inventory: [axe.id],
        carried: [{ ...axe, description: "You cannot see it." }],
        soundChanges: described([...stop, ...resume]),
      });
      expect(await look(guest)).toEqual({
        ...dark,
        soundChanges: described([...guestStop, ...heardOnly(resume)]),
      });
    } finally {
      listener.socket.close();
    }
  });
});
