// test-tier: 0
// test-seconds: 14
// test-claim: Acts that guests in earshot hear, and whose hearing ends a wait or comes before the
//   clock event, have their reaction messages consumed from the real Queue; a death ends its work.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { recordedResponse } from "./referee-scenarios.js";
import { advanceCommand, truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

/** The irreversible world with a lamp and a keeper that burn, and a hum while no flame is in the hall. */
async function writePack(directory: string) {
  const { manifest, resources } = await buildVisitorWorldSource(false, true);
  const path = "policies/visitors.json";
  const policy = decodeResource(resources[path]!, path) as { entities: { id: string }[] };
  resources[path] = encodeResource({
    ...policy,
    entities: policy.entities.map((e) => (/hammer|master/.test(e.id) ? { ...e, light: true } : e)),
    standingSounds: [
      {
        ...{ id: "hum", spaceId: "beacon.tower", radius: 2, silentWhenBurningIn: ["beacon.hall"] },
        ...{ description: "A low hum.", stopped: "The hum stops.", returned: "The hum returns." },
      },
    ],
  });
  const entry = manifest.policies.find((item: { path: string }) => item.path === path);
  entry.sha256 = await sha256Hex(resources[path]);
  // Time moves in a world of births and deaths only with a stream to draw them from.
  manifest.randomStreams.push({ ...manifest.randomStreams[0], name: "lifecycle" });
  manifest.expectedSeedProjectionHash =
    "d7eb456d33ef10b80fdf1d6a62b2b32f567759416ee59e822874e5aaf9c32ce0";
  await writeFile(join(directory, "manifest.json"), encodeResource(manifest));
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(directory, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}

it("consumes the message of an act that changes a standing sound a guest hears", async () => {
  if (!isNativeWorldOwnerChild()) {
    const pack = await mkdtemp(join(tmpdir(), "reaction-hearing-"));
    try {
      await writePack(pack);
      await runNativeWorldOwnerProcess(
        "apps/runtime/test/reaction-hearing.journey.postgres.test.ts",
        pack,
        {
          queues: true,
          async prepare(fixture) {
            const births = "clockgrove_birth.world_birth_states";
            const born = await truthOf(fixture)(`SELECT clock_policy FROM ${births}`);
            const clock = { ...(decodeCanonicalNode(JSON.parse(born)) as object), time: "play" };
            await truthOf(fixture)(`SET session_replication_role = replica;
              UPDATE ${births} SET clock_policy = '${JSON.stringify(encodeCanonicalNode(clock))}'`);
          },
        },
      );
    } finally {
      await rm(pack, { recursive: true, force: true });
    }
    return;
  }
  const modelTransport = async () => recordedResponse('{"proposal":{"kind":"kill"}}');
  await withNativeWorldOwner(
    async ({ sql, submit, request, world, scope, logs }) => {
      const act = async (
        key: string,
        type: string,
        fields: object,
        status = 200,
        credential?: string,
      ) => {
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
        const done = "(consumed_at IS NOT NULL OR dead_lettered_at IS NOT NULL)";
        await waitForOwnerSql(sql, `SELECT count(*) ${message} AND ${done}`, "1");
        return [
          await sql(`SELECT string_agg(event_type, ',' ORDER BY partition_sequence)
            FROM clockgrove.events WHERE command_id='${key}'`),
          JSON.parse(await sql(`SELECT payload ${message} AND consumed_at IS NOT NULL`)),
        ];
      };
      const guest = "outsider-session-token";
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
      await act("guest-join", "visitor.join", {}, 200, guest);
      const lamp = "beacon.hammer";
      await sense("light", { kind: "light", target: lamp });
      const wait = { instruction: { kind: "wait", perception: "sound" } };
      await act("wait", "visitor.stand", wait, 200, guest);
      await act("cover", "containment.put", { objectId: lamp, containerId: "beacon.chest" });
      // A message names the act's first event and counts its public ones: it says nothing of a hearing.
      expect(await settled("cover")).toEqual([
        "containment.put,visitor.hearing,visitor.hearing,visitor.standing",
        { eventId: "cover:event:0", eventCount: 2 },
      ]);
      const uncover = { kind: "removeFromContainer", objectId: lamp, containerId: "beacon.chest" };
      await act("uncover", "visitor.mobility", { action: uncover });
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
      const place = "tenant_id,world_id,timeline_id,space_id";
      const from = "FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'";
      await sql(`SET session_replication_role = replica;
        INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
          SELECT tenant_id,'talk',principal_id,persona_id ${from};
        INSERT INTO clockgrove.conversation_sessions (${place},partition_id,session_id,actor_id,voice_mode)
          SELECT ${place},(SELECT partition_id FROM clockgrove.partition_states),'talk','beacon.master','cognitive' ${from};
        INSERT INTO clockgrove.actor_activations (${place},actor_id,causal_root,activation_id,principal_id,
            configuration_id,reason,evidence,session_id,message_id,input,status,outcome)
          SELECT ${place},'beacon.master','root','wake',principal_id,'wake','{"kind":"operator","commandId":"before"}',
            'operator request','talk','message','Consider the world','pending','admitted' ${from};
        INSERT INTO clockgrove.consolidation_jobs (${place},actor_id,consolidation_id,slot,simulation_time,
            policy_version,state,reserved_microusd,principal_id)
          SELECT ${place},'beacon.master','consolidation:${"0".repeat(64)}',1,1,'1','requested',0,principal_id ${from}`);
      const strike = "Strike the keeper with the hammer.";
      const blow = { toolId: lamp, targetId: "visitor-object-0", action: strike };
      await act("warn", "visitor.referee", blow, 409);
      await act("lethal", "visitor.referee", { ...blow, confirmCommandId: "warn" });
      expect(await settled("lethal")).toEqual([
        "visitor.referee,lifecycle.died,visitor.hearing,visitor.hearing,ClockPolicyChanged",
        { eventId: "lethal:event:0", eventCount: 3 },
      ]);
      expect(
        await sql(`SELECT s.state, a.status, a.outcome, j.state, j.reason FROM clockgrove.conversation_sessions s
          JOIN clockgrove.actor_activations a USING (actor_id) JOIN clockgrove.consolidation_jobs j USING (actor_id)`),
      ).toBe("locked|completed|actor_dead|failed|actor_dead");
      expect((await request("/dispatches/dlq", {})).body).toEqual([]);
      expect(logs().filter((log) => log.includes("inconsistent"))).toEqual([]);
    },
    { modelTransport },
  );
});
