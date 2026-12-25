// test-tier: 1
// test-seconds: 70
// test-claim: Looking closely tells the same plain facts of a thing in a town and in a private world
//  of its pack, by sense, know-how and state alone, and whoever sees the player sees them look.
// test-reason: One answer crosses the pack's installed facts, two worlds' databases and the guest's tools.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { decodeVisitorReceipt, visitorRequest } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, journalOf, poster, visitor } from "./guest-shared-world.js";

const fact = (subject: string, name: string, value: unknown, secret?: true) => ({
  subject,
  fact: name,
  status: "confirmed",
  value,
  ...(secret && { secret }),
});
const FACTS = [
  fact("beacon.axe-01", "condition", "newly ground"),
  fact("beacon.axe-01", "mass", 1800),
  fact("beacon.axe-01", "material", "ash and iron"),
  fact("beacon.axe-01", "script", "harbour hand"),
  fact("beacon.axe-01", "writing", "Property of the light"),
  fact("beacon.chair", "condition", "hollow", true),
  fact("beacon.chair", "script", "old runes"),
  fact("beacon.chair", "writing", "The stair is false"),
  fact("beacon.chest", "restsOn", "a false floor", true),
  fact("beacon.desk", "condition", "freshly planed"),
  fact("visitor", "reads", ["harbour hand"]),
  fact("visitor", "senses", ["sight", "touch"]),
];
const BOTH = ["sight", "touch"];
const learned = (name: string, words: string, senses = BOTH) =>
  expect.objectContaining({ fact: name, senses, words });
const HEFT = learned("mass", "It has some weight to it.", ["touch"]);
const DESK = "A chart desk bolted to the floor. It is made of wood.";
const UNKNOWN = {
  status: "refused",
  code: "unknown-target",
  reason: "Try listening or feeling around here.",
};
const WORDS = "What is that desk made of?";

const lighthouse = async (
  onTestFinished: Parameters<typeof guestWorlds>[0],
  facts = FACTS,
  extra: object = {},
  stacks?: Record<string, readonly [string, number]>,
  recipes?: readonly object[],
) =>
  (await guestWorlds(onTestFinished))("facts", true, undefined, {
    facts,
    ...(stacks && { stacks }),
    ...(recipes && { recipes }),
    policy: ({ spaces }) => ({
      ...extra,
      spaces: spaces.map((room) => (room.id === "beacon.gallery" ? { ...room, dark: true } : room)),
    }),
    refereeScript: {
      [WORDS]: { kind: "act", act: { kind: "examine" }, answers: { first: "5" } },
    },
  });
type Guest = { readonly token: string; readonly personaId: string };

it("tells the same plain facts in a town and in a private world of its pack", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const { call } = await lighthouse(onTestFinished);
  /** The same examinations and changes in one world, and what `other` is told after them. */
  const play = async (one: Guest, other: Guest) => {
    const act = async ({ token }: Guest, name: string, args: object) =>
      (await call(name, { token, ...args })).value.outcome;
    const examine = async (who: Guest, target: string) => {
      const { status, code, reason, examined } = await act(who, "shared_examine", { target });
      return examined ?? { status, code, reason };
    };
    const lit = [];
    for (const target of ["beacon.axe-01", "Chair", "beacon.chest", "beacon.desk"])
      lit.push(await examine(one, target));
    await act(one, "shared_use", {
      toolId: "beacon.hammer",
      targetId: "beacon.desk",
      use: "strike",
    });
    const marked = [await examine(one, "beacon.desk"), await examine(other, "beacon.desk")];
    await act(one, "shared_carry", { act: "pickup", thingId: "beacon.axe-01" });
    await act(one, "shared_go", { exit: "north" });
    const inHand = await examine(one, "beacon.axe-01");
    await act(one, "shared_carry", { act: "drop", thingId: "beacon.axe-01" });
    const lost = [await examine(one, "beacon.axe-01"), await examine(one, "beacon.no-such")];
    return { lit, marked, inHand, lost };
  };
  const join = async (args = {}) => (await call("shared_join", args)).value as Guest;
  const inTown = await play(await join(), await join());

  const axe = {
    targetId: "beacon.axe-01",
    name: "Axe",
    text: "A sharp axe with a red head. It has some weight to it. It is made of ash and iron. It is newly ground. It reads: “Property of the light”",
    facts: [
      HEFT,
      learned("material", "It is made of ash and iron."),
      learned("condition", "It is newly ground."),
      learned("writing", "It reads: “Property of the light”", ["sight"]),
    ],
  };
  const marked = {
    targetId: "beacon.desk",
    name: "Desk",
    text: `${DESK} It bears a deep mark.`,
    facts: [
      learned("material", "It is made of wood."),
      learned("condition", "It bears a deep mark."),
    ],
  };
  expect(inTown).toEqual({
    lit: [
      axe,
      // Its secret and the runes nobody here reads are in no part of the answer.
      {
        targetId: "beacon.chair",
        name: "Chair",
        text: "A high-backed oak chair. It is made of wood.",
        facts: [learned("material", "It is made of wood.")],
      },
      // A thing with nothing but untold facts reads as one with none.
      {
        targetId: "beacon.chest",
        name: "Chest",
        text: "A sea chest with a hinged lid. You notice nothing more about it.",
        facts: [],
      },
      {
        targetId: "beacon.desk",
        name: "Desk",
        text: `${DESK} It is freshly planed.`,
        facts: [
          learned("material", "It is made of wood."),
          learned("condition", "It is freshly planed."),
        ],
      },
    ],
    // What one player did to it is so for the next.
    marked: [marked, marked],
    inHand: {
      targetId: "beacon.axe-01",
      name: "Axe",
      text: "It has some weight to it. It is made of ash and iron. It is newly ground.",
      facts: [
        HEFT,
        learned("material", "It is made of ash and iron.", ["touch"]),
        learned("condition", "It is newly ground.", ["touch"]),
      ],
    },
    // In the dark a thing that lies there is refused as one that is not there.
    lost: [UNKNOWN, UNKNOWN],
  });

  const mine = (await call("start_world", { entry: "invited" })).value;
  const friend = (await call("enter_world", { invitation: mine.invitation })).value;
  expect(await play(mine, friend)).toEqual(inTown);
});

it("is seen by whoever could see the player, characters included, and takes no time", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const running = await lighthouse(
    onTestFinished,
    FACTS,
    {
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
    },
    { hammer: ["coin", 12] },
  );
  const { call, world } = running;
  const join = async () => (await call("shared_join")).value as Guest;
  const [looker, near, next] = [await join(), await join(), await join()];
  await call("shared_go", { token: next.token, exit: "north" });
  const { events, read, replays } = journalOf(running);
  const post = poster(world.origin);
  const scope = await guestScope(world.origin, looker.token);
  const context = async () =>
    (
      await post("/v1/runtime/visitors/context", { version: 1, ...scope }, looker.token)
    ).json() as Promise<Record<string, unknown>>;
  const named = async (target: string) => {
    const { body } = visitorRequest(scope as never, await context(), { kind: "examine", target });
    return (await post("/v1/runtime/commands", body, looker.token)).json();
  };
  const saw = async ({ token }: Guest) =>
    (await call("shared_wait", { token })).value.items.filter(
      ({ category }: { category: string }) => category === "examine",
    );
  const { partitionRevision } = await context();
  const before = (await events()).length;

  const answer = await named("beacon.axe-01");
  const receipt = decodeVisitorReceipt(answer);
  expect(receipt.examined?.name).toBe("Axe");
  expect(receipt.examined?.facts[0]).toMatchObject({ fact: "mass", value: "weighty" });
  const { outcome } = (await call("shared_attempt", { token: looker.token, text: WORDS })).value;
  expect(outcome).toMatchObject({
    status: "committed",
    text: `You look closely at Desk. ${DESK} It is freshly planed.`,
  });
  // Neither moved the clock or the world, and who saw is kept from the one who looked.
  expect(await context()).toMatchObject({ partitionRevision });
  expect(decodeVisitorReceipt(await named("beacon.axe-01")).simulationTime).toBe(
    receipt.simulationTime,
  );
  expect(JSON.stringify(answer)).not.toContain("beacon.master");
  const seen = (thing: string) =>
    expect.objectContaining({
      text: `${visitor(looker.personaId).name} looks closely at ${thing}.`,
      personId: looker.personaId,
    });
  expect(await saw(near)).toEqual([seen("Axe"), seen("Desk"), seen("Axe")]);
  expect([await saw(next), await saw(looker)]).toEqual([[], []]);
  const looks = async (from: number) =>
    (await events()).slice(from).map(({ type, payload }) => ({ type, payload }));
  const look = (objectId: string) => ({
    type: "visitor.examined",
    payload: {
      objectId,
      spaceId: "beacon.hall",
      witnesses: expect.arrayContaining(["beacon.master"]),
    },
  });
  expect(await looks(before)).toEqual(["beacon.axe-01", "beacon.desk", "beacon.axe-01"].map(look));

  // What the player divided off or brought is named to those who can see it, never by its words.
  await call("shared_carry", { token: looker.token, act: "pickup", thingId: "beacon.hammer" });
  const { thingId: coins } = (
    await call("shared_commons", {
      token: looker.token,
      kind: "amount-divide",
      objectId: "beacon.hammer",
      quantity: 4,
    })
  ).value.outcome;
  await call("shared_say", { token: looker.token, text: "Hello." });
  const [guest] = await read(
    "SELECT tenant_id,world_id,principal_id FROM clockgrove.events WHERE event_type='VisitorSpeech'",
  );
  const item = randomUUID();
  await read(
    `INSERT INTO clockgrove.media_desk_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
       VALUES ($1,$2,$3,$4,'photo','words','A pier in the rain.')`,
    [...Object.values(guest!), item],
    guest!.principal_id,
  );
  const { thingId: print } = (await call("shared_bring", { token: looker.token, item })).value
    .outcome;
  for (const thingId of [coins, print]) {
    await call("shared_carry", { token: looker.token, act: "drop", thingId });
    expect(decodeVisitorReceipt(await named(thingId)).examined?.targetId).toBe(thingId);
  }
  expect(await saw(near)).toEqual([seen("coins"), seen("Print")]);

  // Where it is dark nobody sees it, though they stand beside the player.
  await call("shared_carry", { token: looker.token, act: "pickup", thingId: "beacon.axe-01" });
  await call("shared_go", { token: looker.token, exit: "north" });
  const count = (await events()).length;
  await named("beacon.axe-01");
  expect(await looks(count)).toEqual([
    {
      type: "visitor.examined",
      payload: { objectId: "beacon.axe-01", spaceId: "beacon.gallery", witnesses: [] },
    },
  ]);
  expect(await saw(next)).toEqual([]);
  await replays();
});

it("tells a body that only hears nothing by sight, in the answer or the look beside it", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const hears = FACTS.map((each) =>
    each.fact === "senses" ? { ...each, value: ["hearing"] } : each,
  );
  const cord = {
    id: "cord",
    name: "A cord",
    uses: [{ kind: "log", quantity: 8 }],
    makes: { kind: "coin", quantity: 1 },
  };
  const stacks = { "axe-01": ["log", 20], chest: ["coin", 3] } as const;
  const world = (facts: typeof FACTS) => lighthouse(onTestFinished, facts, {}, stacks, [cord]);
  const [{ call }, sighted] = await Promise.all([world(hears), world(FACTS)]);
  const [one, other] = [
    (await call("shared_join")).value as Guest,
    (await call("shared_join")).value as Guest,
  ];
  const strike = { toolId: "beacon.hammer", targetId: "beacon.desk", use: "strike" };
  await call("shared_use", { token: other.token, ...strike });
  const { outcome, look } = (
    await call("shared_examine", { token: one.token, target: "beacon.desk" })
  ).value;
  expect(outcome.examined).toMatchObject({
    text: "You notice nothing more about it.",
    facts: [],
  });
  const things = JSON.stringify(look);
  expect(things).toContain("beacon.desk");
  expect(things).not.toMatch(/deep mark|bolted/u);
  /** What a player's look and close look tell of the twenty logs in their hands. */
  const holding = async (at: typeof call, token: string) => {
    const logs = "beacon.axe-01";
    const { look } = (await at("shared_carry", { token, act: "pickup", thingId: logs })).value;
    const { outcome } = (await at("shared_examine", { token, target: logs })).value;
    const amount = outcome.examined.facts.find(({ fact }: { fact: string }) => fact === "amount");
    return { counted: look.counted, makes: look.makes, amount: amount?.value };
  };
  expect(await holding(call, one.token)).toEqual({});
  const { token } = (await sighted.call("shared_join")).value as Guest;
  expect(await holding(sighted.call, token)).toEqual({
    counted: [{ id: "beacon.axe-01", count: 20, unit: "logs" }],
    makes: [{ id: "cord", name: "A cord" }],
    amount: 20,
  });
  // They may still try, and are answered as anyone is.
  const cut = { kind: "amount-divide", objectId: "beacon.axe-01", quantity: 4 };
  const divided = (await call("shared_commons", { token: one.token, ...cut })).value;
  expect(divided.outcome.status).toBe("committed");
  expect(divided.look).not.toHaveProperty("counted");
  // Nor do they see another look closely.
  const { items } = (await call("shared_wait", { token: other.token })).value;
  expect(items.filter(({ category }: { category: string }) => category === "examine")).toEqual([]);
});
