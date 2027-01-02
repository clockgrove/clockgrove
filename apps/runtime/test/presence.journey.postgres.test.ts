// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: Connected visitors see only local actors and observe arrival, idle, return and
//   departure on authenticated scene sockets.
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeObserverSceneMessage,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  type SceneClientControl,
  type ScenePresence,
  type SceneWhoIsHereResult,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("lists only visible actors and reports visitor arrival, idle, return and departure", async () => {
  await runNativeWorldOwnerJourney("fixture+perceptions", async (owner) => {
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe');
      INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
        SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
    const outsider = "outsider-session-token";
    const sockets: { close(): void }[] = [];
    const open = async (credential?: string, subscribe = true) => {
      const exchanged = await owner.request(CONNECTION_TICKET_ROUTE, owner.scope, credential);
      const { ticket } = decodeConnectionTicket(exchanged.body);
      const url = new URL("/v1/projection", (await owner.origin()).replace(/^http/u, "ws"));
      url.search = new URLSearchParams(owner.scope).toString();
      const socket = new WebSocket(url, [SCENE_PROTOCOL, `${SCENE_TICKET_PREFIX}${ticket}`]);
      sockets.push(socket);
      const send = (control: SceneClientControl) =>
        socket.send(encodeSceneConnectionControl(control));
      const events: ScenePresence[] = [];
      const rosters: SceneWhoIsHereResult[] = [];
      let ready = false;
      socket.addEventListener("open", () => {
        send({ protocolVersion: 1, type: "resume", lastAppliedRevision: null });
        if (subscribe) send({ protocolVersion: 1, type: "who_is_here" });
      });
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
          if (frame.type === "snapshot") ready = true;
          return;
        }
        const frame = decodeSceneServerControl(wire);
        if (frame.type === "who_is_here_result") rosters.push(frame);
        if (frame.type === "presence") events.push(frame);
        if (frame.type === "perception")
          send({ protocolVersion: 1, type: "perception_ack", cursor: frame.cursor });
      });
      await expect.poll(() => ready).toBe(true);
      if (subscribe) await expect.poll(() => rosters.length).toBe(1);
      const read = async () => {
        const index = rosters.length;
        send({ protocolVersion: 1, type: "who_is_here" });
        await expect.poll(() => rosters.length).toBe(index + 1);
        return rosters[index]?.actors;
      };
      return { events, read, socket, initial: rosters[0]?.actors };
    };
    const submit = async (
      key: string,
      type: string,
      fields: object,
      revision: bigint | null,
      credential?: string,
    ) => {
      const result = await owner.submit(
        {
          ...advanceCommand(owner.world, key, 0n, revision),
          type,
          payload: { schemaVersion: 1, ...fields },
        },
        {},
        credential,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    };
    const keeper = { kind: "inhabitant", id: "beacon.master", name: "Keeper" };
    const visitor = { kind: "visitor", id: "persona-outsider", name: "persona-outsider" };
    const event = (event: string) => ({ protocolVersion: 1, type: "presence", ...visitor, event });
    try {
      await submit("local", "visitor.join", {}, null);
      await submit("other", "visitor.join", {}, null, outsider);
      const local = await open();
      expect(local.initial).toEqual([keeper]);
      expect(await local.read()).toEqual([keeper]);
      const other = await open(outsider);
      await expect.poll(() => local.events).toEqual([event("arrived")]);
      const expectVisitor = async (status: string) => {
        const actors = await local.read();
        expect(actors).toHaveLength(2);
        expect(actors).toEqual(
          expect.arrayContaining([keeper, { ...visitor, status, idleMs: expect.any(Number) }]),
        );
        const actor = actors?.find((a) => a.kind === "visitor");
        if (actor?.kind !== "visitor") throw new Error("Missing visitor");
        return actor.idleMs;
      };
      const active = await expectVisitor("active");
      expect(active).toBeGreaterThanOrEqual(0);
      await owner.clock.advance(300_000);
      expect(await expectVisitor("away")).toBeGreaterThanOrEqual(active + 300_000);
      await expect.poll(() => local.events).toEqual(["arrived", "away"].map(event));
      await submit(
        "take",
        "visitor.mobility",
        { action: { kind: "pickup", objectId: "beacon.hammer" } },
        0n,
        outsider,
      );
      await expect.poll(() => local.events).toEqual(["arrived", "away", "back"].map(event));
      expect(await expectVisitor("active")).toBeLessThan(300_000);
      await submit("north", "visitor.move", { exit: "north" }, 1n, outsider);
      await expect.poll(() => local.events).toEqual(["arrived", "away", "back", "left"].map(event));
      expect(await local.read()).toEqual([keeper]);
      expect(await other.read()).toEqual([
        { kind: "inhabitant", id: "beacon.pilot", name: "Pilot" },
      ]);
      await submit("south", "visitor.move", { exit: "south" }, 2n, outsider);
      const reunited = ["arrived", "away", "back", "left", "arrived"];
      await expect.poll(() => local.events).toEqual(reunited.map(event));
      const query = new URLSearchParams(owner.scope);
      expect(await owner.request(`/scene/reset?${query}`, null)).toEqual({
        status: 200,
        body: { reset: true },
      });
      expect(await expectVisitor("active")).toBeLessThan(300_000);
      await owner.clock.advance(300_000);
      await submit(
        "drop",
        "visitor.mobility",
        { action: { kind: "drop", objectId: "beacon.hammer" } },
        3n,
        outsider,
      );
      const returned = [...reunited, "away", "back"];
      await expect.poll(() => local.events).toEqual(returned.map(event));
      expect(await expectVisitor("active")).toBeLessThan(300_000);
      await owner.request(`/scene/hold?${query}&authorization`, null);
      const pending = local.read();
      try {
        await expect
          .poll(async () => (await owner.request(`/scene/held?${query}`, null)).body)
          .toEqual({ held: true });
        await submit("out", "visitor.move", { exit: "north" }, null, outsider);
        await submit("in", "visitor.move", { exit: "south" }, null, outsider);
      } finally {
        await owner.request(`/scene/release?${query}`, null);
      }
      await pending;
      const roundTrip = [...returned, "left", "arrived"];
      await expect.poll(() => local.events).toEqual(roundTrip.map(event));
      expect(await owner.request(`/scene/reset?${query}`, null)).toEqual({
        status: 200,
        body: { reset: true },
      });
      other.socket.close();
      await expect.poll(() => local.events).toEqual([...roundTrip, "left"].map(event));
      expect(await local.read()).toEqual([keeper]);

      local.socket.close();
      await expect
        .poll(async () => (await owner.request(`/scene/attachments?${query}`, null)).body)
        .toEqual([]);
      await open(outsider, false);
      await owner.clock.advance(120_000);
      const beforeAction = owner.clock.now();
      await submit(
        "retake",
        "visitor.mobility",
        { action: { kind: "pickup", objectId: "beacon.hammer" } },
        4n,
        outsider,
      );
      await owner.clock.advance(310_000);
      expect((await owner.request(`/scene/reset?${query}`, null)).body).toEqual({ reset: true });
      const first = await open();
      expect(first.initial).toEqual([
        keeper,
        { ...visitor, status: "away", idleMs: expect.any(Number) },
      ]);
      const idle = first.initial?.find((actor) => actor.kind === "visitor");
      expect(idle?.idleMs).toBeGreaterThanOrEqual(310_000);
      expect(idle?.idleMs).toBeLessThanOrEqual(owner.clock.now() - beforeAction);
    } finally {
      for (const socket of sockets) socket.close();
    }
  });
});
