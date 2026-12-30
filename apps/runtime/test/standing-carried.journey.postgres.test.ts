// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A carried heap is divided or offered to a follower on schedule across places and only its worker learns why a job without its heap ended.
import { advanceDueWork } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlDueWorkReader,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import type { Json } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { placeOwners } from "./places-fixture.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it.each(["amount-divide", "amount-give", "give"])(
  "finishes work on the same carried logs upstairs with %s",
  async (kind) => {
    const giving = kind !== "amount-divide";
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { submit, sql, identity, provisioned, visitors, authorization, target } =
        await visitorFixture(fixture, "amounts", undefined, false, async (source) => {
          const path = "policies/behavior.json";
          const data = decodeResource(source.resources[path]!, path) as Json;
          data.policy.places = [
            { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall"] },
            { placeId: "beacon.above", spaces: ["beacon.store", "beacon.tower"] },
          ];
          await putResource(source, "policies", path, data);
          await editVisitorPolicy(source, (p) => ({
            ...p,
            workActs: [kind],
            actLengths: { [kind]: 2000 },
          }));
        });
      const bo = {
        principalId: decodeOpaqueId("bo", "PrincipalId"),
        worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
        personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
      };
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','bo');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'bo','bo-member','bo-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader';
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,'beacon.store',principal_id,membership_id||'-above',persona_id||'-above',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id IN ('reader','bo')`);
      const logs = "beacon.axe-01";
      const start = provisioned.world.birth.state.simulationTime;
      await withClient(fixture.environment, async (client) => {
        const { deliver } = placeOwners(client, provisioned, sql);
        const below =
          "SELECT revision FROM clockgrove.partition_states WHERE document::text LIKE '%beacon.below%'";
        for (const worker of giving ? [identity] : [identity, bo]) {
          const act = async (key: string, input?: string | object, type?: string) => {
            const rev = input ? BigInt(await sql(below)) : null;
            const answer = await submit(worker.principalId + key, input, rev, worker, type);
            expect(answer.value, key).not.toHaveProperty("refusal");
            expect(answer.outcome).toBe("committed");
          };
          const stand = (key: string, instruction: object) =>
            act(key, { instruction }, "visitor.stand");
          await act("join");
          const objectId = worker === identity ? logs : "beacon.hammer";
          if (worker === identity) await act("take", { kind: "pickup", objectId });
          await act("walk", "north");
          if (giving) {
            await submit("bojoin", undefined, null, bo);
            await submit("bowalk", "north", BigInt(await sql(below)), bo);
            const instruction = { kind: "follow", personaId: identity.personaId };
            await submit("follow", { instruction }, null, bo, "visitor.stand");
          }
          const type = kind === "give" ? "visitor.mobility" : "visitor.commons";
          const recipient = { kind: "persona", personaId: bo.personaId };
          const action =
            kind === "give"
              ? { kind, objectId, recipient }
              : { kind, objectId, quantity: 8, ...(giving && { to: bo.personaId }) };
          await stand("work", { kind: "work", type, payload: { action }, count: 2 });
          await act("climb", "up");
          await deliver();
        }
        const partitionId = await sql(
          "SELECT partition_id FROM clockgrove.partition_states WHERE space_id='beacon.store'",
        );
        const route = {
          partitionId: decodeOpaqueId(partitionId, "PartitionId"),
          spaceId: decodeOpaqueId("beacon.store", "SpaceId"),
          streamId: decodeOpaqueId(partitionId + ":stream", "StreamId"),
        };
        const dueWork = new PostgreSqlDueWorkReader(client);
        const pending = () => dueWork.pendingWork(authorization, { ...target, ...route });
        const owner = new PostgreSqlWorldOwnerReader(client);
        const read = async () =>
          (await owner.hydrate(authorization, { ...target, ...route })).document.state;
        const heap = async () => (await read()).entities.find((e) => e.objectId === logs);
        expect(await heap()).toMatchObject({
          heldBy: { personaId: "reader-persona-above" },
          resource: { quantity: 20 },
        });
        const ids = new Set<string>();
        for (const ms of [2000n, 4000n]) {
          const quantity = ms === 2000n ? 12 : 4;
          expect((await pending())?.standingDueAt).toBe(start + ms);
          const answer = await advanceDueWork(
            { ...provisioned.partition, route, through: start + ms, settle: true },
            {
              dueWork,
              journal: new PostgreSqlWorldCommandJournal(client),
              behavior: {
                ...provisioned.behavior,
                visitorPolicyFor: async () => visitors.policy,
                spacesFor: async () => visitors.spaceDefinitions,
              },
            },
          );
          expect(answer.status).toBe("advanced");
          const events = answer.commands.flatMap((c) => c.events);
          expect(events.map((e) => e.type)).not.toContain("visitor.standing");
          if (giving) {
            const gift = (await read()).gifts?.[0];
            expect(gift?.to).toEqual({
              principalId: "bo",
              worldMembershipId: "bo-member-above",
              personaId: "bo-persona-above",
            });
            ids.add(gift!.id);
          } else expect(await heap()).toMatchObject({ resource: { quantity } });
        }
        expect((await pending())?.standingDueAt).toBeUndefined();
        if (giving) return expect(ids.size).toBe(2);
        const ended = await sql(
          `SELECT json_agg(json_build_array(principal_id,causation_id,payload->>'ended') ORDER BY principal_id) FROM clockgrove.events WHERE event_type='visitor.standing' AND payload ? 'ended'`,
        );
        expect(JSON.parse(ended)).toEqual([
          ["bo", "bowork:event:0", "You did not bring what you need for that work."],
          ["reader", "readerwork:event:0", "You finished the work you asked for."],
        ]);
      });
    });
  },
);
