// test-tier: 1
// test-seconds: 28
// test-claim: Only a current gift accepted by the named visitor transfers. Both checks use live rules and loads, and each witness knows only their own discoveries.
// test-reason: Exercises guest tools, membership, projections and replay against the served PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("offers, answers and hands over only a still permitted gift", async ({ onTestFinished }) => {
  const hammer = "beacon.hammer",
    chair = "beacon.chair",
    chest = "beacon.chest",
    axe = "beacon.axe-01";
  const world = await (await guestWorlds(onTestFinished))("gift", true, undefined, {
    time: "play",
    policy: (p) => ({
      carrying: true,
      entities: p.entities.map((e) => (e.id === axe ? { ...e, discoverBy: "touch" } : e)),
      mobility: {
        ...p.mobility!,
        archetypes: p.mobility!.archetypes.map((k) =>
          k.id === chest + "-kind" ? { ...k, mobility: "world" } : k,
        ),
        bindings: [
          ...p.mobility!.bindings,
          {
            policyId: "no-hammers",
            policyVersion: "1",
            scopeType: "object",
            scopeId: hammer,
            rules: { give: "deny" },
          },
        ],
      },
    }),
    facts: [
      { subject: axe, fact: "mass", value: 14000 },
      { subject: chair, fact: "size", value: "armful" },
      { subject: chest, fact: "mass", value: 1000 },
      { subject: hammer, fact: "mass", value: 12000 },
    ],
  });
  const join = async () => (await world.call("shared_join")).value;
  const a = await join(),
    b = await join(),
    c = await join();
  type Player = { token: string; personaId: string };
  const run = async (p: Player, tool: string, args = {}) => {
    const result = await world.call(tool, { token: p.token, ...args });
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const look = (p: Player) => run(p, "shared_look");
  const carry = async (p: Player, act: string, thingId: string, toId?: string) =>
    (await run(p, "shared_carry", { act, thingId, ...(toId && { toId }) })).outcome;
  const ok = { status: "committed" };
  const offer = async (id: string) => {
    expect(await carry(a, "give", id, b.personaId)).toMatchObject(ok);
    return (await look(b)).gifts[0].id as string;
  };
  const ended = {
    status: "refused",
    code: "gift-refused",
    // What ended it follows, where the player perceived that since their last look.
    reason: expect.stringMatching(/^That offer is no longer open\./u),
  };
  const name = (p: Player) => "Guest " + p.personaId.slice(14, 20);
  const giver = name(a),
    receiver = name(b);
  expect(await carry(a, "pickup", chest)).toMatchObject(ok);
  const first = await offer(chest);
  expect((await look(b)).gifts).toEqual([
    { id: first, incoming: true, personId: a.personaId, personName: giver, name: "Chest" },
  ]);
  expect((await look(a)).inventory).toEqual([chest]);
  expect(await carry(c, "accept", first)).toMatchObject(ended);
  const second = await offer(chest);
  expect(await carry(b, "accept", first)).toMatchObject(ended);
  expect(await carry(a, "withdraw", second)).toMatchObject(ok);
  expect(await carry(b, "accept", second)).toMatchObject({
    ...ended,
    reason: `That offer is no longer open. ${giver} withdraws the offer of Chest to ${receiver}.`,
  });
  expect(await carry(b, "decline", await offer(chest))).toMatchObject(ok);
  expect((await look(c)).perceived).toContain(`${receiver} declines Chest from ${giver}.`);
  const dropped = await offer(chest);
  expect(await carry(a, "drop", chest)).toMatchObject(ok);
  expect((await look(b)).perceived).toContain(`${giver}'s offer of Chest to ${receiver} ends.`);
  expect(await carry(a, "pickup", chest)).toMatchObject(ok);
  expect(await carry(b, "accept", dropped)).toMatchObject(ended);
  for (const who of [a, b]) {
    const pending = await offer(chest);
    expect((await run(who, "shared_go", { exit: "north" })).outcome).toMatchObject(ok);
    expect((await look(who === a ? b : a)).perceived).toContain(
      `${giver}'s offer of Chest to ${receiver} ends.`,
    );
    expect((await run(who, "shared_go", { exit: "south" })).outcome).toMatchObject(ok);
    expect(await carry(b, "accept", pending)).toMatchObject(ended);
  }
  const empty = await offer(chest);
  expect(await carry(a, "pickup", hammer)).toMatchObject(ok);
  const forbidden = {
    status: "refused",
    reason: "Visitors cannot give objects here under no-hammers@1.",
  };
  expect(await carry(a, "give", hammer, b.personaId)).toMatchObject(forbidden);
  const put = async (kind: string, objectId: string) =>
    expect(
      (await run(a, "play_act", { action: { kind, objectId, containerId: chest } })).outcome,
    ).toMatchObject(ok);
  await put("put", hammer);
  expect(await carry(b, "accept", empty)).toMatchObject({
    ...forbidden,
    reason: `${forbidden.reason} ${giver} puts Hammer in Chest.`,
  });
  await put("take-out", hammer);
  expect(await carry(a, "drop", hammer)).toMatchObject(ok);
  expect(await carry(b, "pickup", chair)).toMatchObject(ok);
  expect(await carry(b, "accept", empty)).toMatchObject({
    code: "too-much",
    reason: "You cannot accept the gift because your hands are full.",
  });
  expect(await carry(b, "drop", chair)).toMatchObject(ok);
  expect(await carry(b, "pickup", hammer)).toMatchObject(ok);
  expect((await run(a, "play_act", { action: { kind: "touch" } })).outcome).toMatchObject(ok);
  const handle = "visitor-object-9";
  expect(await carry(a, "pickup", handle)).toMatchObject(ok);
  await put("put", handle);
  expect(await carry(b, "accept", empty)).toMatchObject({
    code: "too-much",
    // The axe is hidden from the receiver, so the reason names only "something".
    reason: `You cannot accept the gift because it is too heavy with what you already carry. ${giver} puts something in Chest.`,
  });
  await put("take-out", handle);
  expect(await carry(b, "drop", hammer)).toMatchObject(ok);
  const hidden = await offer(handle);
  const pending = (await look(b)).gifts;
  expect(pending).toEqual([
    { id: hidden, incoming: true, personId: a.personaId, personName: giver },
  ]);
  expect((await look(c)).perceived).toContain(`${giver} offers something to ${receiver}.`);
  expect(await carry(b, "accept", hidden)).toMatchObject(ok);
  expect((await look(b)).inventory).toEqual([handle]);
  expect((await look(c)).perceived).toContain(
    `${receiver} accepts something from ${giver}. ${giver} gives something to ${receiver}.`,
  );
  expect((await look(a)).inventory).toEqual([chest]);
  const journal = journalOf(world);
  const events = await journal.events();
  expect(
    events.some((e) => e.type === "visitor.commons" && e.payload.fact?.action === "offer"),
  ).toBe(true);
  expect(
    events
      .filter((e) => e.type === "visitor.mobility" && e.payload.action.kind === "give")
      .map((e) => e.payload.action.objectId),
  ).toEqual([axe]);
  await journal.replays();
});
