// test-tier: 1
// test-seconds: 35
// test-claim: Guests keep their goods and debt at sign-in. Only the creditor and the friend told of default raise rent.
// test-reason: Account transfer and personal offers read the same Worker journal and PostgreSQL beliefs.
import { expect, it } from "vitest";
import { member } from "./account-tools.js";
import { adminSql } from "./admin-sql.js";
import { sharedWorld } from "./shared-world.js";

for (const station of [true, false]) {
  it(`keeps the debtor's identity at the ${station ? "station" : "monastery"}`, async ({
    onTestFinished,
  }) => {
    const { world, call, fixture } = await sharedWorld(station, onTestFinished);
    const { token, personaId } = (await call("play_join", { name: "Rue" })).value;
    const thingId = "beacon.axe-01";
    await call("play_act", { token, action: { kind: "carry", act: "pickup", thingId } });
    const promised = { kind: station ? "filter" : "candle", quantity: 2 };
    const other = { kind: "character", objectId: "beacon.master" };
    const deadline = "300000";
    const offer = await call("play_act", {
      token,
      action: { kind: "delivery-offer", role: "debtor", other, promised, deadline },
    });
    const before = offer.value.look;
    expect(before).toMatchObject({
      inventory: [thingId],
      deliveries: [{ promised, remaining: 2, deadline, status: "accepted", role: "debtor" }],
    });
    const { pass } = (await call("make_pass", { token })).value;
    const account = await member(world.origin, world.player.credential);
    const arrival = await account("use_pass", { pass });
    expect(arrival).toMatchObject({
      personaId,
      look: { inventory: [thingId], deliveries: before.deliveries },
    });
    const rents = (prices: number[]) =>
      ["beacon.master", "beacon.pilot", "beacon.porter"].map((residentId, i) => ({
        residentId,
        unitPrice: prices[i],
      }));
    expect(arrival.look.shopOffers).toMatchObject(rents([3, 3, 3]));
    const signed = { token: arrival.token };
    await account("play_act", { ...signed, action: { kind: "sleep", minutes: 5 } });
    expect((await account("play_look", signed)).look.deliveries).toBeUndefined();
    const beliefs = () =>
      adminSql(
        fixture!.environment,
        `SELECT actor_id,payload->'deed'->>'source',payload->'deed'->>'tellerId',payload->'deed'->'doer'->>'personId'
        FROM clockgrove.actor_beliefs WHERE payload->'proposition'->>'relation'='defaulted' ORDER BY actor_id`,
      );
    const creditor = `beacon.master|heard||${personaId}`;
    await expect.poll(beliefs, { timeout: 30000 }).toContain(creditor);
    await account("play_act", { ...signed, action: { kind: "sleep", minutes: 3 } });
    await expect
      .poll(beliefs, { timeout: 30000 })
      .toBe(`${creditor}\nbeacon.pilot|told|beacon.master|${personaId}`);
    expect((await account("play_look", signed)).look.shopOffers).toMatchObject(rents([5, 5, 3]));
  });
}
