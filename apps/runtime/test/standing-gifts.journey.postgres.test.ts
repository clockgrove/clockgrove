// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Repeated whole and divided gifts offer to the current local recipient and still require acceptance.
import { advanceDueWork } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlDueWorkReader,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("offers whole and divided gifts repeatedly while the recipient is here", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, identity, provisioned, visitors, authorization, target, route } =
      await visitorFixture(fixture, "amounts", undefined, false, async (source) => {
        await editVisitorPolicy(source, (p) => ({
          ...p,
          workActs: ["give", "amount-give"],
          actLengths: { give: 2000, "amount-give": 2000 },
        }));
      });
    const bo = {
      principalId: decodeOpaqueId("bo", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','bo');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'bo','bo-member','bo-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    await submit("join");
    await submit("bo-here", undefined, null, bo);
    const objectId = "beacon.axe-01";
    const revision = async () =>
      BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
    expect((await submit("take", { kind: "pickup", objectId }, await revision())).outcome).toBe(
      "committed",
    );
    const stand = async (key: string, type: string, action: object) => {
      const result = await submit(
        key,
        { instruction: { kind: "work", type, payload: { action }, count: 2 } },
        null,
        identity,
        "visitor.stand",
      );
      expect(result.outcome).toBe("committed");
    };
    let through = BigInt(await sql("SELECT simulation_time FROM clockgrove.partition_states"));
    const advance = () =>
      withClient(fixture.environment, async (client) => {
        through += 2000n;
        const answer = await advanceDueWork(
          { ...provisioned.partition, through, settle: true },
          {
            dueWork: new PostgreSqlDueWorkReader(client),
            journal: new PostgreSqlWorldCommandJournal(client),
            behavior: {
              ...provisioned.behavior,
              visitorPolicyFor: async () => visitors.policy,
              spacesFor: async () => visitors.spaceDefinitions,
            },
          },
        );
        expect(answer.status).toBe("advanced");
        expect(answer.commands.flatMap((c) => c.events).map((e) => e.type)).not.toContain(
          "visitor.commons",
        );
        return (
          await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, {
            ...target,
            ...route,
          })
        ).document.state;
      });
    const gift = {
      kind: "give",
      objectId,
      recipient: { kind: "persona", personaId: bo.personaId },
    };
    await stand("whole", "visitor.mobility", gift);
    const first = (await advance()).gifts?.[0];
    expect(first).toMatchObject({ objectId, from: identity, to: bo });
    const second = (await advance()).gifts?.[0];
    expect(second).toMatchObject({ objectId, from: identity, to: bo });
    expect(second?.id).not.toBe(first?.id);
    await stand("parts", "visitor.commons", {
      kind: "amount-give",
      objectId,
      quantity: 3,
      to: bo.personaId,
    });
    for (const remaining of [17, 14]) {
      const state = await advance();
      const offered = state.gifts?.[0];
      expect(offered).toMatchObject({ from: identity, to: bo });
      expect(state.entities.find((e) => e.objectId === objectId)?.resource?.quantity).toBe(
        remaining,
      );
      expect(state.entities.find((e) => e.objectId === offered?.objectId)?.resource?.quantity).toBe(
        3,
      );
      const accepted = await submit(
        "accept-" + remaining,
        { kind: "accept-gift", giftId: offered?.id },
        await revision(),
        bo,
      );
      expect(accepted.value).toMatchObject({
        inventory: expect.arrayContaining([offered?.objectId]),
      });
    }
    await stand("away", "visitor.mobility", gift);
    expect((await submit("go", "north", await revision(), bo)).outcome).toBe("committed");
    const after = await advance();
    expect(after.gifts).toBeUndefined();
    expect(
      after.visitors?.find((b) => b.principalId === identity.principalId)?.standing,
    ).toHaveProperty("ended", "Choose another visitor in this room.");
  });
});
