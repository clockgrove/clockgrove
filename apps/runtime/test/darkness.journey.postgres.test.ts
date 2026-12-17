import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { decodeBrowserScope, decodeRecordedWhy } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { writeDarkVisitorWorld } from "./visitor-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("replays two visitors finding their way, their belongings and the cause of the silence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dark-lighthouse-"));
  try {
    await writeDarkVisitorWorld(directory);
    await runNativeWorldOwnerJourney(directory, async (owner) => {
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe');
        INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
          SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants;
        INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
            roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
      const guest = "outsider-session-token";
      const scope = { version: 1, ...owner.scope };
      const look = async (credential?: string) =>
        (await owner.request("/v1/runtime/visitors/look", scope, credential)).body;
      const act = async (
        key: string,
        kind: string,
        fields: object = {},
        status = 200,
        credential?: string,
      ) => {
        const revision =
          kind === "mobility" || kind === "move"
            ? BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"))
            : null;
        const result = await owner.submit(
          {
            ...advanceCommand(owner.world, key, 0n, revision),
            type: `visitor.${kind}`,
            payload: { schemaVersion: 1, ...fields },
          },
          {},
          credential,
        );
        expect(result.status, key + JSON.stringify(result.body)).toBe(status);
        return decodeCanonicalNode(result.body);
      };
      const take = (key: string, objectId: string, status = 200, credential?: string) =>
        act(key, "mobility", { action: { kind: "pickup", objectId } }, status, credential);
      const drop = (key: string, objectId: string) =>
        act(key, "mobility", { action: { kind: "drop", objectId } });
      const walk = (exit: string) => act(`guest-${exit}`, "move", { exit }, 200, guest);
      await act("join", "join");
      await act("guest", "join", {}, 200, guest);
      const scene = (actor: string, cursor?: string) => {
        const context = constructTrustedExecutionContext({
          ...scope,
          ...testPlayerCaller,
          principalId: `principal-${actor}`,
          worldMembershipId: `membership-${actor}`,
          personaId: `persona-${actor}`,
          roles: ["member"],
          grants: ["runtime:world-command", "runtime:world-observe"],
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
          correlationId: "hum",
          requestId: "hum",
          codeVersion: "test",
          protocolVersion: 1,
        });
        return owner.withSqlClient((client) =>
          readScenePerceptions(
            client,
            new PostgreSqlWorldOwnerReader(client),
            context,
            {
              principalId: context.principalId,
              acknowledgedRevision: null,
              connectionVersion: 1,
              audience: {
                ...decodeBrowserScope(owner.scope),
                privacyClass: "public_scene",
                interest: { selection: null, conversation: false, operator: false },
              },
            },
            { describe: false, cues: [], ...(cursor ? { cursor } : {}) },
          ),
        );
      };
      const readerCursor = (await scene("runtime")).cursor;
      const guestCursor = (await scene("outsider")).cursor;
      const dark = {
        ok: true,
        spaceId: "beacon.hall",
        name: "Darkness",
        description: "It is too dark to see.",
        entities: [],
        exits: [],
        inventory: [],
        sounds: ["A low hum."],
        hearings: [],
      };
      expect(await look()).toEqual(dark);
      const blocked = {
        value: { refusal: { code: "too-dark", reason: "It is too dark to find that way." } },
      };
      expect(await act("lost", "move", { exit: "north" }, 409)).toMatchObject(blocked);
      const hint = {
        value: {
          refusal: { code: "unknown-target", reason: "Try listening or feeling around here." },
        },
      };
      expect(await take("guess", "beacon.axe-01", 409)).toMatchObject(hint);
      expect(await take("feel", "Lantern")).toMatchObject({
        value: { inventory: ["beacon.hammer"] },
      });
      const target = { target: "Lantern" };
      const stop = {
        kind: "sound-stopped",
        soundId: "hum",
        personaId: "persona-runtime",
        spaceId: "beacon.hall",
        commandId: "ignite",
        text: "Silence.",
      };
      const back = {
        ...stop,
        kind: "sound-returned",
        commandId: "snuff",
        text: "The hum returns.",
      };
      const relit = { ...stop, commandId: "floor" };
      const again = { ...back, commandId: "dark" };
      const ignition = await act("ignite", "light", target);
      expect(ignition).toMatchObject({
        value: { hearings: [stop] },
        events: [{ type: "VisitorSense" }, { type: "VisitorHearing", payload: stop }],
      });
      expect(ignition).toHaveProperty("events.0.payload", { kind: "light" });
      expect(JSON.stringify(encodeCanonicalNode(ignition))).not.toContain("persona-outsider");
      const lit = await look();
      expect(lit).toMatchObject({ name: "Lighthouse hall", sounds: [], hearings: [stop] });
      expect(JSON.stringify(lit)).not.toMatch(/axe|chair|desk|chest/i);
      expect(await take("shape", "Desk", 409)).toMatchObject({
        value: {
          refusal: { code: "group", reason: "You cannot tell the shapes apart in the light." },
        },
      });
      expect(await act("snuff", "extinguish", target)).toMatchObject({
        value: { hearings: [back] },
      });
      await drop("drop", "beacon.hammer");
      expect(await take("recover", "Lantern")).toMatchObject({
        value: { inventory: ["beacon.hammer"] },
      });
      await drop("leave", "beacon.hammer");
      expect(await act("touch", "touch")).toMatchObject({
        value: { found: [{ id: "visitor-object-7", name: "Chair" }] },
      });
      expect(await take("take-chair", "Chair")).toMatchObject({
        value: { inventory: ["visitor-object-7"] },
      });
      await drop("replace", "visitor-object-7");
      expect(await act("listen", "listen")).toMatchObject({
        value: { found: [{ id: "visitor-object-9", name: "Axe" }] },
      });
      expect(await take("stranger", "Axe", 409, guest)).toMatchObject(hint);
      const axe = await take("take-axe", "Axe");
      expect(JSON.stringify(encodeCanonicalNode(axe))).not.toContain("beacon.axe-01");
      expect(axe).toMatchObject({
        value: { inventory: ["visitor-object-9"] },
      });
      expect(await act("floor", "light", target)).toMatchObject({ value: { hearings: [relit] } });
      await walk("north");
      expect(await look(guest)).toMatchObject({ name: "Chart gallery", sounds: [] });
      expect(await act("dark", "extinguish", target)).toMatchObject({
        value: { hearings: [again] },
      });
      const heard = [stop, back, relit, again].map((event) => ({
        ...event,
        personaId: "persona-outsider",
        spaceId: event === again ? "beacon.gallery" : "beacon.hall",
      }));
      expect(await look(guest)).toEqual({ ...dark, spaceId: "beacon.gallery", hearings: heard });
      expect(await owner.request("/v1/runtime/visitors/map", scope, guest)).toEqual({
        status: 200,
        body: {
          ...scope,
          places: [
            { spaceId: "beacon.hall", name: "Darkness", exits: [] },
            { spaceId: "beacon.gallery", name: "Darkness", exits: [] },
          ],
        },
      });
      await walk("up");
      expect(await look(guest)).toEqual({ ...dark, spaceId: "beacon.tower", hearings: heard });
      await walk("down");
      await walk("south");
      expect(await act("still-lost", "move", { exit: "north" }, 409)).toMatchObject(blocked);
      await act("remember", "move", { exit: "north" }, 200, guest);
      const rows: { eventId: string; payload: unknown }[] = JSON.parse(
        await owner.sql(`SELECT jsonb_agg(jsonb_build_object('eventId',event_id,'payload',payload) ORDER BY partition_sequence)
        FROM clockgrove.events WHERE event_type='VisitorHearing'`),
      );
      expect(rows.map((row) => row.payload)).toEqual([
        heard[0],
        stop,
        heard[1],
        back,
        heard[2],
        relit,
        heard[3],
        again,
      ]);
      for (const [index, commandId] of ["ignite", "snuff", "floor", "dark"].entries()) {
        const eventId = rows[index * 2]!.eventId;
        const why = await owner.request("/v1/runtime/why", { ...scope, eventId });
        expect(why.status, JSON.stringify(why.body)).toBe(200);
        expect(decodeRecordedWhy(why.body)).toMatchObject({
          entry: { kind: "event", eventId },
          commandId,
          receiptStatus: "committed",
        });
      }
      await take("carry", "Lantern");
      expect(await act("torch", "light", target)).toMatchObject({
        value: { hearings: [{ ...stop, commandId: "torch" }] },
      });
      expect(await act("stairs", "move", { exit: "north" })).toMatchObject({
        value: { hearings: [] },
      });
      expect(await act("climb", "move", { exit: "up" })).toMatchObject({
        value: { hearings: [{ ...back, spaceId: "beacon.tower", commandId: "climb" }] },
      });
      for (const [actor, cursor] of [
        ["runtime", readerCursor],
        ["outsider", guestCursor],
      ] as const) {
        const { frames } = await scene(actor, cursor);
        expect(
          frames.flatMap((frame) =>
            frame.type === "perception" && frame.modality === "sound" ? [frame.description] : [],
          ),
        ).toEqual([
          "Silence.",
          "The hum returns.",
          "Silence.",
          "The hum returns.",
          "Silence.",
          "The hum returns.",
        ]);
      }
      const live = [await look(), await look(guest)];
      await expectHistoryReplayInert(owner);
      await owner.hibernateSpace();
      expect([await look(), await look(guest)]).toStrictEqual(live);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
