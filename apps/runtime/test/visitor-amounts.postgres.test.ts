// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Two visitors divide, give, trade and join what comes in amounts, and what each then
//   holds, whose it is, and every event of it, is alike on today's journal and on a place's memory
import { decodeOpaqueId } from "@clockgrove/contracts";
import { visitorsOf } from "@clockgrove/kernel";
import { PostgreSqlPlaceJournal, PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readVisitorPlot } from "../src/visitor-plot.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

type World = Awaited<ReturnType<typeof visitorFixture>>;
const [LOGS, PURSE] = ["beacon.axe-01", "beacon.hammer"];
const alice = {
  principalId: decodeOpaqueId("alice", "PrincipalId"),
  worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
  personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
};

/** Plays the claim, and answers what each visitor holds at the end of it. */
async function play(fixture: DatabaseFixture, world: World, journal?: PostgreSqlPlaceJournal) {
  const { sql, submit, authorization, target, route, identity: reader } = world;
  await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
    INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
      FROM clockgrove.world_memberships WHERE principal_id='reader'`);
  let acts = 0;
  const act = async (by: typeof reader, input?: object, type?: string) => {
    const at =
      input === undefined || type === "visitor.commons"
        ? null
        : BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
    const key = `act-${acts++}`;
    const { value } = await submit(key, input, at, by, type, undefined, journal);
    return value.status === "refused" ? value.refusal : value;
  };
  const change = (by: typeof reader, action: object) => act(by, { action }, "visitor.commons");
  const committed = { status: "committed" };

  await act(reader);
  await act(alice);
  await act(reader, { kind: "pickup", objectId: LOGS });
  await act(alice, { kind: "pickup", objectId: PURSE });
  const divided = await change(reader, { kind: "amount-divide", objectId: LOGS, quantity: 8 });
  expect(divided).toMatchObject({
    ...committed,
    eventCount: 2,
    actText: "You split off 8 logs, leaving 12 logs.",
  });
  const { made } = divided as unknown as { made: string };
  const accept = async (offered: unknown) =>
    expect(
      await act(alice, { kind: "accept-gift", giftId: (offered as { giftId: string }).giftId }),
    ).toMatchObject(committed);
  const part = await change(reader, {
    kind: "amount-give",
    objectId: made,
    quantity: 3,
    to: alice.personaId,
  });
  expect(part).toMatchObject({ ...committed, eventCount: 2 });
  await accept(part);
  expect(
    await change(reader, { kind: "amount-give", objectId: made, quantity: 1, to: "nobody" }),
  ).toMatchObject({ code: "gift-refused" });
  // No command but a visitor's own takes units out of their hands.
  expect(await act(alice, { objectId: LOGS, quantity: 2 }, "amount.divide")).toMatchObject({
    check: "containment.possession",
  });
  // What is joined leaves the hands it was in before it leaves the world.
  expect(
    await change(reader, { kind: "amount-join", objectId: made, withObjectId: LOGS }),
  ).toMatchObject({ ...committed, eventCount: 2 });
  await change(reader, {
    kind: "trade-offer",
    to: alice.personaId,
    give: "log",
    giveQuantity: 7,
    want: "coin",
    wantQuantity: 5,
  });
  const tradeId = await sql(
    "SELECT payload#>>'{fact,offer,tradeId}' FROM clockgrove.events WHERE payload#>>'{fact,action}'='trade-offer'",
  );
  // Neither holds a plot, and each reads the offer's id all the same.
  const scope = { ...target, partitionId: route.partitionId, spaceId: route.spaceId };
  const { state } = await withClient(
    fixture.environment,
    async (client) =>
      (await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope)).document,
  );
  for (const { personaId } of [reader, alice]) {
    const installed = { policy: { spaces: [], entities: [] } };
    const read = { state, personaId, installed, sight: {}, resources: { resources: [] } };
    const named = { ...read, personaName: (id: string) => id };
    expect(await readVisitorPlot({} as never, named as never, {})).toMatchObject({
      plot: null,
      offers: [{ id: tradeId, give: { kind: "log", quantity: 7 } }],
    });
  }
  // Both sides move in the one event that settles it.
  expect(await change(alice, { kind: "trade-accept", tradeId })).toMatchObject({
    ...committed,
    eventCount: 1,
  });

  await change(reader, {
    kind: "trade-offer",
    to: alice.personaId,
    give: "log",
    giveQuantity: 1,
    want: "coin",
    wantQuantity: 1,
  });
  const unwanted = await sql(
    `SELECT payload#>>'{fact,offer,tradeId}' FROM clockgrove.events
      WHERE payload#>>'{fact,action}'='trade-offer' ORDER BY partition_sequence DESC LIMIT 1`,
  );
  expect(await change(alice, { kind: "trade-decline", tradeId: unwanted })).toMatchObject(
    committed,
  );

  // Alice's purse is hers wherever it lies, and nobody takes it up before she says so.
  expect(await change(alice, { kind: "own-claim", objectId: PURSE })).toMatchObject(committed);
  await act(alice, { kind: "drop", objectId: PURSE });
  const take = { kind: "pickup", objectId: PURSE };
  expect(await act(reader, take)).toMatchObject({ code: "not-yours" });
  const claim = { kind: "own-claim", objectId: PURSE };
  expect(await change(reader, claim)).toMatchObject({ code: "not-yours" });
  const allow = { kind: "own-allow", objectId: PURSE, to: reader.personaId };
  expect(await change(alice, allow)).toMatchObject(committed);
  expect(await act(reader, take)).toMatchObject(committed);
  const recipient = { kind: "persona", personaId: alice.personaId };
  await accept(await act(reader, { kind: "give", objectId: PURSE, recipient }));

  // Read back from the rows, by the visitor's own hands.
  return withClient(fixture.environment, async (client) => {
    const owner = await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope);
    const amounts = new Map(
      owner.document.state.entities.map(({ objectId, resource }) => [objectId, resource]),
    );
    const held = ({ personaId }: typeof reader) =>
      visitorsOf(owner.document.state)
        .heldBy([personaId])
        .map(({ objectId }) => {
          const amount = amounts.get(objectId);
          return `${amount?.quantity} ${amount?.kind}`;
        })
        .sort();
    const events = await sql(
      `SELECT jsonb_agg(jsonb_build_array(command_id,event_type,payload) ORDER BY partition_sequence)
        FROM clockgrove.events`,
    );
    return { hands: { reader: held(reader), alice: held(alice) }, events };
  });
}

it("keeps what visitors divide, give, trade and join, on the rows and in a place's memory", async () => {
  const hands = { reader: ["10 log", "5 coin"], alice: ["3 log", "7 coin", "7 log"] };
  let events = "";
  await withDisposableDatabase(async (rows: DatabaseFixture) => {
    const played = await play(rows, await visitorFixture(rows, "amounts"));
    expect(played.hands).toEqual(hands);
    events = played.events;
  });
  await withDisposableDatabase(async (memory: DatabaseFixture) => {
    const world = await visitorFixture(memory, "amounts");
    await withClient(memory.environment, async (client) => {
      const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n });
      const played = await play(memory, world, journal);
      expect(played.hands).toEqual(hands);
      expect(JSON.parse(played.events)).toEqual(JSON.parse(events));
      expect(journal.actsWritten).toBeGreaterThan(10);
    });
  });
});
