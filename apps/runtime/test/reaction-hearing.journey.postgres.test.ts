// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: Acts that guests in earshot hear, and whose hearing ends a wait or comes before the
//   clock event, have their reaction messages consumed from the real Queue; a death ends its work.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
import { actorWork, actorWorkState, ENDED_WORK } from "./journal-request.js";
import { recordedResponse } from "./referee-scenarios.js";
import { lid } from "./resident-witness.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

/** The irreversible world where time moves with play, a lamp and the keeper burn, and an unlit hall hums. */
async function burningSource() {
  const source = await buildVisitorWorldSource(false, true);
  const { manifest, resources } = source;
  const rewrite = async (path: string, edit: (policy: Json) => object) => {
    resources[path] = encodeResource(edit(decodeResource(resources[path]!, path) as Json));
    const entry = manifest.policies.find((item: Json) => item.path === path);
    entry.sha256 = await sha256Hex(resources[path]);
  };
  await rewrite("policies/clock.json", (clock) => ({ ...clock, time: "play" }));
  const hum = { id: "hum", spaceId: "beacon.tower", radius: 2, description: "A low hum." };
  const words = { stopped: "The hum stops.", returned: "The hum returns." };
  await rewrite("policies/visitors.json", (policy) => ({
    ...policy,
    fastenings: [{ ...lid, fastened: true }],
    entities: policy.entities.map((e: Json) =>
      /hammer|master/.test(e.id)
        ? { ...e, light: { flame: true, heat: true, waterSensitive: false } }
        : e,
    ),
    // Light shines through the shared fixture's open chest. Here the lid must cover the lamp.
    mobility: {
      ...policy.mobility,
      archetypes: policy.mobility.archetypes.map((kind: Json) =>
        kind.id === "beacon.chest-kind" ? { ...kind, container: { open: false } } : kind,
      ),
    },
    standingSounds: [{ ...hum, ...words, silentWhenBurningIn: ["beacon.hall"] }],
  }));
  // Time moves in a world of births and deaths only with a stream to draw them from.
  manifest.randomStreams.push({ ...manifest.randomStreams[0], name: "lifecycle" });
  manifest.expectedSeedProjectionHash =
    "18b5f3ef730c62f0bb7e0e1a719a5840dc48626d61786a744b15995a2cacabca";
  return source;
}

it("consumes the message of an act that changes a standing sound a guest hears", async ({
  onTestFinished,
}) => {
  if (!isNativeWorldOwnerChild()) {
    const pack = await mkdtemp(join(tmpdir(), "reaction-hearing-"));
    onTestFinished(() => rm(pack, { recursive: true, force: true }));
    await writePack(pack, await burningSource());
    const file = "apps/runtime/test/reaction-hearing.journey.postgres.test.ts";
    await runNativeWorldOwnerProcess(file, pack, { queues: true });
    return;
  }
  const modelTransport = async () => recordedResponse('{"proposal":{"kind":"kill"}}');
  await withNativeWorldOwner(
    async ({ sql, submit, request, world, scope, logs }) => {
      const act = async (key: string, type: string, fields: object, status = 200) => {
        const credential = key.startsWith("guest") ? "outsider-session-token" : undefined;
        const attempt = async () => {
          const revision = BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
          const command = { ...advanceCommand(world, key, 0n, revision), type };
          return submit({ ...command, payload: { schemaVersion: 1, ...fields } }, {}, credential);
        };
        let result = await attempt();
        // The world first lives through the time the last act took, and says so, as to any client.
        while (/world_catching_up|world_command_conflict/.test(JSON.stringify(result.body)))
          result = await attempt();
        expect(result.status, JSON.stringify([key, result.body])).toBe(status);
      };
      const sense = (key: string, action: object) => act(key, "visitor.sense", { action });
      /** The act's events in order, and its message once it is settled. */
      const settled = async (key: string) => {
        const message = `FROM clockgrove.event_dispatches WHERE dispatch_id='${key}:dispatch:world-reactions'`;
        const done = "coalesce(consumed_at, dead_lettered_at) IS NOT NULL";
        await waitForOwnerSql(sql, `SELECT count(*) ${message} AND ${done}`, "1");
        return [
          await sql(`SELECT string_agg(event_type, ',' ORDER BY partition_sequence)
            FROM clockgrove.events WHERE command_id='${key}'`),
          JSON.parse(await sql(`SELECT payload ${message} AND consumed_at IS NOT NULL`)),
        ];
      };
      await sql(`INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd)
          VALUES ('${scope.tenantId}','${scope.worldId}',true,1000000);
        INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
          VALUES ('${scope.tenantId}','principal-outsider');
        INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
            roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
      await act("join", "visitor.join", {});
      await sense("listen", { kind: "listen" });
      await act("guest-join", "visitor.join", {});
      const lamp = "beacon.hammer";
      await sense("light", { kind: "light", target: lamp });
      const wait = { kind: "wait", perception: "sound" };
      await act("guest-wait", "visitor.stand", { instruction: wait });
      await act("cover", "containment.put", { objectId: lamp, containerId: "beacon.chest" });
      // A message names the act's first event and counts its public ones: it says nothing of a hearing.
      expect(await settled("cover")).toEqual([
        "containment.put,visitor.hearing,visitor.hearing,visitor.standing",
        { eventId: "cover:event:0", eventCount: 2 },
      ]);
      await act("open", "visitor.unfasten", { target: "beacon.chest" });
      await act("uncover", "containment.remove", { objectId: lamp, containerId: "beacon.chest" });
      await act("carry", "visitor.mobility", { action: { kind: "pickup", objectId: lamp } });
      await act("go", "visitor.move", { exit: "north" });
      await act("greet", "visitor.say", { text: "How is the lamp?", actorId: "beacon.pilot" });
      await act("back", "visitor.move", { exit: "south" });
      expect(await settled("back")).toEqual([
        "VisitorTransition,visitor.mobility,exchange.ended,visitor.hearing,visitor.hearing,ClockPolicyChanged",
        { eventId: "back:event:0", eventCount: 4 },
      ]);
      await sense("douse", { kind: "extinguish", target: lamp });
      await sense("kindle", { kind: "light", target: "visitor-object-0" });
      // The keeper stands in a room without a partition of its own, where no session opens unaided.
      const { tenantId, worldId, timelineId, spaceId } = scope;
      const place = `'${tenantId}','${worldId}','${timelineId}','${spaceId}','principal-runtime'`;
      const partition = "(SELECT partition_id FROM clockgrove.partition_states)";
      await sql(`SET session_replication_role = replica;
        ${actorWork(place, partition, "beacon.master", 0)}`);
      const blow = { toolId: lamp, targetId: "visitor-object-0", action: "Strike the keeper." };
      await act("warn", "visitor.referee", blow, 409);
      await act("lethal", "visitor.referee", { ...blow, confirmCommandId: "warn" });
      expect(await settled("lethal")).toEqual([
        "visitor.referee,lifecycle.died,visitor.hearing,visitor.hearing,ClockPolicyChanged",
        { eventId: "lethal:event:0", eventCount: 3 },
      ]);
      expect(await sql(actorWorkState("beacon.master"))).toBe(ENDED_WORK);
      expect((await request("/dispatches/dlq", {})).body).toEqual([]);
      expect(logs().filter((log) => log.includes("inconsistent"))).toEqual([]);
    },
    { modelTransport },
  );
});
