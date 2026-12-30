// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: Residents recall bringing and hidden exchanges across recovery without learning private contents, and media records name the resident who left it to its witnesses.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TalkReceipt } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { playtest } from "../../../packages/simulator/test/fixtures/holdings-playtest.js";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { hands } from "./lighthouse-world.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerJourney,
} from "./world-owner/native-harness.js";

it("remembers visible media and hidden gestures by sense after restart", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-media-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  if (!isNativeWorldOwnerChild()) {
    const fixture = await buildVisitorWorldSource(true);
    // The native harness observes the first space by ID. Put the hall before the gallery
    // so the authorized physical snapshot and the visitor's entry room coincide.
    const { spaces, actors, policies } = fixture.manifest;
    for (const entry of [...spaces, ...actors, ...policies]) {
      const bytes = fixture.resources[entry.path]!;
      const text = new TextDecoder().decode(bytes);
      if (entry.path === "policies/perception.json") {
        const perception = decodeResource(bytes, entry.path) as Json;
        perception.actors.push("beacon.lamp");
        perception.policy.occlusions.push({ observerId: "beacon.pilot", modality: "sight" });
        const resource = encodeResource(perception);
        fixture.resources[entry.path] = resource;
        entry.sha256 = await sha256Hex(resource);
        continue;
      }
      const renamed =
        entry.id === "beacon.pilot"
          ? text.replaceAll('"beacon.gallery"', '"beacon.hall"')
          : text.replaceAll('"beacon.gallery"', '"beacon.upper"');
      if (renamed === text) continue;
      if (entry.id === "beacon.gallery") entry.id = "beacon.upper";
      const resource = new TextEncoder().encode(renamed);
      fixture.resources[entry.path] = resource;
      entry.sha256 = await sha256Hex(resource);
    }
    const path = "policies/disclosure.json";
    const resource = encodeResource({
      type: "clockgrove.disclosure-policy",
      schemaVersion: 1,
      actors: ["beacon.master", "beacon.pilot", "beacon.lamp"].map((actorId) => ({
        actorId,
        withhold: [],
      })),
    });
    fixture.resources[path] = resource;
    fixture.manifest.policies.push({
      id: "beacon.disclosure",
      version: 1,
      path,
      sha256: await sha256Hex(resource),
    });
    await writePack(
      directory,
      await editVisitorPolicy(fixture, (p) => ({
        ...p,
        entities: p.entities.map((item) =>
          item.id === "beacon.master" ? { ...item, manner: { heeds: ["drop"] } } : item,
        ),
        mobility: {
          ...hands,
          acceptsGifts: ["beacon.master"],
          bindings: hands.bindings.map((binding) => ({
            ...binding,
            scopeId: fixture.manifest.id,
            rules: { ...binding.rules, give: "allow" },
          })),
        },
        holdings: [{ id: "hand", stream: "weather", ...playtest.holdings }],
        bringing: {
          level: "words",
          photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
          recording: { becomes: "a cassette", needsPlayer: false, perVisitor: 3, worldTotal: 9 },
        },
      })),
    );
  }
  await runNativeWorldOwnerJourney(
    directory,
    async (owner) => {
      const { sql, scope } = owner;
      await sql(`UPDATE clockgrove.world_memberships SET roles=array_append(roles,'world-guest'),
 grants=ARRAY(SELECT DISTINCT unnest(grants||ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
 privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}';
 INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
 SELECT DISTINCT tenant_id,'principal-outsider' FROM clockgrove.world_memberships;
 INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-guest-abcdef',roles,grants,privacy_ceiling,now()
 FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
      const other = "outsider-session-token";
      const act = async (key: string, type: string, fields: object = {}, token?: string) => {
        const result = await owner.submit(
          {
            ...advanceCommand(
              owner.world,
              key,
              0n,
              BigInt(await sql("SELECT revision FROM clockgrove.partition_states")),
            ),
            type,
            payload: { schemaVersion: 1, ...fields },
          },
          {},
          token,
        );
        expect(result.status, key + JSON.stringify(result.body)).toBe(200);
        expect(JSON.stringify(result.body)).not.toContain('"handling"');
      };
      const scene = async (path = "perception-passes", fields: Record<string, string> = {}) =>
        expect(
          (
            await owner.request(
              `/scene/${path}?${new URLSearchParams({ ...scope, ...fields })}`,
              null,
            )
          ).status,
        ).toBe(200);
      const photo = "0b1f3c52-6a4e-4f0e-9d0a-5f4c1f6f2a11";
      const tape = "0b1f3c52-6a4e-4f0e-9d0a-5f4c1f6f2a12";
      await sql(`INSERT INTO clockgrove.media_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
       VALUES ('${scope.tenantId}','${scope.worldId}','principal-runtime','${photo}','photo','words','PRIVATE-SIGN'),
              ('${scope.tenantId}','${scope.worldId}','principal-runtime','${tape}','sound','words','PRIVATE-VOICE')`);
      await act("join", "visitor.join", { name: "Ada" });
      await act("second", "visitor.join", { name: "Bo" }, other);
      const pieceId = await sql(
        "SELECT payload#>>'{pieces,0}' FROM clockgrove.events WHERE event_type='visitor.holding' AND payload->>'action'='dealt' AND payload#>>'{by,personaId}'!='persona-guest-abcdef'",
      );
      expect(pieceId).toBeTruthy();
      const gesture = (kind: string) =>
        act(kind, "visitor.commons", {
          action: { kind, pieceId, personId: "persona-guest-abcdef" },
        });
      await act("print", "visitor.bring", { item: photo });
      await gesture("show");
      await scene();
      await scene("perception-fault", { on: "true" });
      await act("tape", "visitor.bring", { item: tape });
      await gesture("pass");
      await scene();
      const memories = async () =>
        JSON.parse(
          await sql(`SELECT json_agg(json_build_array(p.actor_id,p.command_id,p.payload->>'modality',e.payload#>>'{place,spaceId}',p.payload#>'{perceived,handling}',e.payload->'participants') ORDER BY p.actor_id,p.actor_sequence)
 FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e ON e.payload#>>'{perceptionIds,0}'=p.event_id AND e.event_type='EpisodeRecorded'
 WHERE p.event_type='PerceptionRecorded' AND p.command_id IN ('print','show','tape','pass')`),
        );
      const seen = (key: string, act: string, thing: string) => [
        "beacon.master",
        key,
        "sight",
        "beacon.hall",
        { act, name: "Ada", thing, ...(thing === "something hidden" && { recipient: "Bo" }) },
        [],
      ];
      const heard = (key: string, act: string) => [
        "beacon.pilot",
        key,
        "sound",
        "beacon.hall",
        { act },
        [],
      ];
      const print = seen("print", "brought out", "Print");
      const show = seen("show", "showed", "something hidden");
      const rustle = heard("show", "showed");
      expect(await memories()).toEqual([print, show, rustle]);
      await owner.replace(true);
      await scene("perception-fault", { on: "false" });
      // While the keeper holds it, its giver left it. Once he lets it go, he did.
      const objectId = await sql(
        "SELECT payload->>'objectId' FROM clockgrove.events WHERE event_type='visitor.brought' AND command_id='print'",
      );
      const left = async (token?: string) => {
        const path = "/v1/runtime/visitors/left";
        const { body } = await owner.request(
          path,
          { scope: { version: 1, ...scope }, target: objectId },
          token,
        );
        return body as { by: object; at: string; text: string };
      };
      const recipient = { kind: "character", objectId: "beacon.master" };
      const give = { kind: "give", objectId, recipient };
      await act("give", "visitor.mobility", { action: give });
      const given = await left(other);
      expect(given).toMatchObject({ by: { name: "Ada" }, at: expect.any(String) });
      await act("away", "visitor.move", { exit: "north" }, other);
      const drop = { characterId: "beacon.master", action: { kind: "drop", objectId } };
      await act("drop", "visitor.ask", drop);
      expect(await left()).toMatchObject({
        by: { id: "beacon.master", name: "Keeper", kind: "inhabitant" },
        text: expect.stringMatching(/^Keeper put .* down on Day /u),
      });
      await act("back", "visitor.move", { exit: "south" }, other);
      expect(await left(other)).toEqual(given);
      await act("gone", "visitor.leave", {}, other);
      await scene();
      await expectHistoryReplayInert(owner);
      expect(await memories()).toEqual([
        print,
        show,
        seen("tape", "brought out", "Cassette"),
        seen("pass", "passed", "something hidden"),
        rustle,
        heard("pass", "passed"),
      ]);
      expect(
        await sql(`SELECT string_agg(e.command_id,',' ORDER BY e.actor_sequence) FROM clockgrove.cognitive_events e JOIN clockgrove.events j ON j.event_id=e.payload->>'sourceEventId'
      WHERE e.event_type='EpisodeRecorded' AND j.event_type='visitor.brought' AND j.payload->>'objectId'=ANY(clockgrove.episode_event_refs(e.tenant_id,e.world_id,e.timeline_id,e.payload))`),
      ).toBe("print,tape");
      const post = (path: string, fields: object) =>
        owner.request(`/v1/runtime/${path}`, { version: 1, ...scope, ...fields });
      const ask = async (actorId: string, text: string) => {
        const created = await post("conversations/create", { actorId });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        const { sessionId } = created.body as { sessionId: string };
        const reply = await post("talk", {
          sessionId,
          messageId: "ask-" + actorId,
          text,
        });
        expect(reply.status, JSON.stringify(reply.body)).toBe(200);
        return (reply.body as TalkReceipt).reply.text;
      };
      const answer = await ask("beacon.master", "Who brought out the cassette?");
      expect(answer).toContain("I saw someone who brought out something.");
      expect(answer).toContain('"Ada"');
      expect(answer).toContain('"Cassette"');
      expect(answer).not.toMatch(/PRIVATE-|PLANTED-/u);
      const heardOnly = await ask("beacon.pilot", "Who passed a hidden piece?");
      expect(heardOnly).toContain("I heard someone pass a hidden piece to someone else.");
      expect(heardOnly).not.toMatch(/PRIVATE-|PLANTED-|Ada|Guest abcdef|"Bo"|Cassette|Print/u);
    },
    { referenceModel: true },
  );
});
