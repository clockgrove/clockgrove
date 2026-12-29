// test-tier: 1
// test-seconds: 15
// test-claim: Guests claim a bolted desk and a held hammer, see only local claims and respect gifts, common goods and consent.
// test-reason: Guest actions, witness cursors and replay share the running world's PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("claims things in reach and shows the claim only to witnesses", async ({ onTestFinished }) => {
  const desk = "beacon.desk",
    hammer = "beacon.hammer",
    chair = "beacon.chair",
    chest = "beacon.chest";
  const world = await (await guestWorlds(onTestFinished))("claims", true, undefined, {
    time: "play",
    behavior: { ownership: { schemaVersion: 1, belongings: [{ objectId: chest, owner: null }] } },
  });
  const { call } = world;
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join(),
    away = await join();
  const run = async ({ token }: { token: string }, tool: string, args = {}) =>
    (await call(tool, { token, ...args })).value;
  const own = async (who: typeof a, objectId: string, kind = "own-claim", to?: string) =>
    (await run(who, "shared_commons", { kind, objectId, ...(to && { to }) })).outcome;
  const carry = async (who: typeof a, thingId: string, act = "pickup", toId?: string) =>
    (await run(who, "shared_carry", { act, thingId, ...(toId && { toId }) })).outcome;
  const done = { status: "committed" };
  const refused = (code: string, reason: string) => ({ status: "refused", code, reason });
  const beyond = refused(
    "target-unreachable",
    "Choose a thing within reach that nobody else is holding.",
  );
  expect((await run(away, "shared_go", { exit: "north" })).outcome).toMatchObject(done);
  expect(await own(away, desk)).toMatchObject(beyond);
  expect(await carry(a, desk)).toMatchObject({ status: "refused" });
  expect(await own(a, desk)).toMatchObject(done);
  const seen = await run(b, "shared_look");
  const name = "Guest " + a.personaId.slice("persona-guest-".length, "persona-guest-".length + 6);
  expect(seen.perceived).toContain(`${name} claims Desk.`);
  expect(seen.owners).toContainEqual(
    expect.objectContaining({ id: desk, by: "claim", whose: name }),
  );
  const absent = await run(away, "shared_look");
  expect(absent.perceived.join(" ")).not.toContain("claims");
  expect(absent.owners).toBeUndefined();
  expect(await own(away, desk)).toMatchObject(beyond);
  expect(await own(b, desk)).toMatchObject(
    refused("not-yours", `The desk belongs to another player. ${name} claims Desk.`),
  );
  expect(await own(a, chest)).toMatchObject(
    refused("policy-denied", "The chest is for everyone here, and stays so."),
  );

  expect(await carry(a, hammer)).toMatchObject(done);
  expect(await own(b, hammer)).toMatchObject({
    ...beyond,
    reason: `${beyond.reason} ${name} takes Hammer.`,
  });
  expect(await own(a, hammer)).toMatchObject(done);
  expect(await carry(a, hammer, "give", b.personaId)).toMatchObject(done);
  expect(await carry(b, (await run(b, "shared_look")).gifts[0].id, "accept")).toMatchObject(done);
  expect(await carry(b, hammer, "drop")).toMatchObject(done);
  await run(a, "shared_look");
  expect(await own(a, hammer)).toMatchObject(
    refused("not-yours", "The hammer belongs to another player."),
  );
  expect((await run(b, "shared_look")).owners).toContainEqual(
    expect.objectContaining({ id: hammer, by: "gift", yours: true }),
  );

  expect(await own(a, chair)).toMatchObject(done);
  expect(await carry(b, chair)).toMatchObject({ status: "refused", code: "not-yours" });
  expect(await own(a, chair, "own-allow", b.personaId)).toMatchObject(done);
  expect(await carry(b, chair)).toMatchObject(done);
  expect(await carry(b, chair, "drop")).toMatchObject(done);
  expect(await own(a, chair, "own-release")).toMatchObject(done);
  expect(await own(b, chair)).toMatchObject(done);
  await journalOf(world).replays();
});
