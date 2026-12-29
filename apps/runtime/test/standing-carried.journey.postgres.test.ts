// test-tier: 0
// test-seconds: 10
// test-claim: A carried heap is divided or offered to a follower on schedule across places and only its worker learns why a job without its heap ended.
import { advanceDueWork, decodeCanonicalNode } from "@clockgrove/application";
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
        for (const worker of giving ? [identity] : [identity, bo]) {
          const act = async (
            key: string,
            input?: string | object,
            type?: string,
            actor = worker,
          ) => {
            const revision =
              input === undefined
                ? null
                : BigInt(
                    await sql(
                      "SELECT revision FROM clockgrove.partition_states WHERE document::text LIKE '%beacon.below%'",
                    ),
                  );
            const answer = await submit(actor.principalId + key, input, revision, actor, type);
            expect(answer.value, key).not.toHaveProperty("refusal");
            expect(answer.outcome).toBe("committed");
          };
          await act("join");
          if (worker === identity) await act("take", { kind: "pickup", objectId: logs });
          await act("walk", "north");
          if (giving) {
            await act("join", undefined, undefined, bo);
            await act("walk", "north", undefined, bo);
            await act(
              "follow",
              { instruction: { kind: "follow", personaId: identity.personaId } },
              "visitor.stand",
              bo,
            );
          }
          const action =
            kind === "give"
              ? { kind, objectId: logs, recipient: { kind: "persona", personaId: bo.personaId } }
              : kind === "amount-give"
                ? { kind, objectId: logs, quantity: 8, to: bo.personaId }
                : {
                    kind: "amount-divide",
                    objectId: worker === identity ? logs : "beacon.hammer",
                    quantity: 8,
                  };
          await act(
            "work",
            {
              instruction: {
                kind: "work",
                type: kind === "give" ? "visitor.mobility" : "visitor.commons",
                payload: { action },
                count: 2,
              },
            },
            "visitor.stand",
          );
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
        expect((await pending())?.standingDueAt).toBe(start + 2000n);
        const advance = async (ms: bigint) => {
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
          expect(
            answer.commands.flatMap((c) => c.events).filter((e) => e.type === "visitor.standing"),
          ).toEqual([]);
        };
        const heap = async () => {
          const [row] = JSON.parse(
            await sql(
              `SELECT json_agg(value) FROM clockgrove.partition_state_rows WHERE collection='thing' AND row_key='${logs}'`,
            ),
          );
          return decodeCanonicalNode(row);
        };
        expect(await heap()).toMatchObject({
          heldBy: { personaId: "reader-persona-above" },
          resource: { quantity: 20 },
        });
        await advance(2000n);
        if (giving) {
          const owner = new PostgreSqlWorldOwnerReader(client);
          const offer = async () =>
            (await owner.hydrate(authorization, { ...target, ...route })).document.state.gifts?.[0];
          const recipient = {
            principalId: "bo",
            worldMembershipId: "bo-member-above",
            personaId: "bo-persona-above",
          };
          const first = await offer();
          expect(first?.to).toEqual(recipient);
          expect((await pending())?.standingDueAt).toBe(start + 4000n);
          await advance(4000n);
          const second = await offer();
          expect(second?.to).toEqual(recipient);
          expect(second?.id).not.toBe(first?.id);
          expect((await pending())?.standingDueAt).toBeUndefined();
          return;
        }
        expect(await heap()).toMatchObject({ resource: { quantity: 12 } });
        await advance(4000n);
        expect(await heap()).toMatchObject({ resource: { quantity: 4 } });
        expect((await pending())?.standingDueAt).toBeUndefined();
        expect(
          JSON.parse(
            await sql(
              `SELECT json_agg(json_build_array(principal_id,causation_id,payload->>'ended') ORDER BY principal_id) FROM clockgrove.events WHERE event_type='visitor.standing' AND payload ? 'ended'`,
            ),
          ),
        ).toEqual([
          ["bo", "bowork:event:0", "You did not bring what you need for that work."],
          ["reader", "readerwork:event:0", "You finished the work you asked for."],
        ]);
      });
    });
  },
);
