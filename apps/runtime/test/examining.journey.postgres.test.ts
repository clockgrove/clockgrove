// test-tier: 1
// test-seconds: 23
// test-claim: Looking closely tells the same plain facts of a thing in a town and in a private world
//  of its pack, by sense, know-how and state alone, and whoever sees the player sees them look.
// test-reason: One answer crosses the pack's installed facts, two worlds' databases and the guest's tools.
import { randomUUID } from "node:crypto";
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { decodeVisitorReceipt, visitorRequest } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, journalOf, line, poster, visitor } from "./guest-shared-world.js";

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
  fact("beacon.axe-01", "material", "iron"),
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
const TOUCH = [
  learned("wetness", "It feels dry.", ["touch"]),
  learned("heat", "It feels cold.", ["touch"]),
];
const DESK = "A chart desk bolted to the floor. It is made of wood.";
const UNKNOWN = {
  status: "refused",
  code: "unknown-target",
  reason: "Try listening or feeling around here.",
};
const WORDS = "What is that desk made of?";
const [FEEL, KINDLE] = ["Feel around here.", "Light the hammer."];
const CUT = "Cut four logs off.";
const CORD = {
  id: "cord",
  name: "A cord",
  uses: [{ kind: "log", quantity: 8 }],
  makes: { kind: "coin", quantity: 1 },
};
const STACKS = { "axe-01": ["log", 20], chest: ["coin", 3] } as const;
type Policy = Parameters<
  Extract<
    NonNullable<NonNullable<Parameters<Awaited<ReturnType<typeof guestWorlds>>>[3]>["policy"]>,
    (...args: never) => unknown
  >
>[0];

const lighthouse = async (
  onTestFinished: Parameters<typeof guestWorlds>[0],
  facts = FACTS,
  extra: object | ((policy: Policy) => object) = {},
  stacks?: Record<string, readonly [string, number]>,
  recipes?: readonly object[],
) =>
  (await guestWorlds(onTestFinished))("facts", true, undefined, {
    facts,
    ...(stacks && { stacks }),
    ...(recipes && { recipes }),
    policy: (policy) => ({
      spaces: policy.spaces.map((room) =>
        room.id === "beacon.gallery" ? { ...room, dark: true } : room,
      ),
      ...(typeof extra === "function" ? extra(policy) : extra),
    }),
    refereeScript: {
      [WORDS]: { kind: "act", act: { kind: "examine" }, answers: { first: "5" } },
      [FEEL]: { kind: "act", act: { kind: "touch" } },
      [KINDLE]: { kind: "act", act: { kind: "light", target: "beacon.hammer" } },
      [CUT]: {
        kind: "act",
        act: { kind: "amount-divide", objectId: "beacon.axe-01" },
        // One who can't count the pile is asked every place a number could have.
        answers: {
          first: "4",
          ...Object.fromEntries(Array.from({ length: 15 }, (_, place) => [`a0_${place + 1}`, "0"])),
        },
      },
    },
  });
type Guest = { readonly token: string; readonly personaId: string };

it.concurrent("tells the same plain facts in a town and in a private world of its pack", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const { call } = await lighthouse(onTestFinished);
  /** The same examinations and changes in one world, and what `other` is told after them. */
  const play = async (one: Guest, other: Guest) => {
    const act = async ({ token }: Guest, name: string, args: object) =>
      (await call(name, { token, ...args })).value.outcome;
    const examine = async (who: Guest, target: string) => {
      const { status, code, reason, examined } = await act(who, "examine", { target });
      return examined ?? { status, code, reason };
    };
    const lit = [];
    for (const target of ["beacon.axe-01", "Chair", "beacon.chest", "beacon.desk"])
      lit.push(await examine(one, target));
    await act(one, "use", {
      toolId: "beacon.hammer",
      targetId: "beacon.desk",
      use: "strike",
    });
    const marked = [await examine(one, "beacon.desk"), await examine(other, "beacon.desk")];
    await act(one, "carry", { act: "pickup", thingId: "beacon.axe-01" });
    await act(one, "go", { exit: "north" });
    const inHand = await examine(one, "beacon.axe-01");
    await act(one, "carry", { act: "drop", thingId: "beacon.axe-01" });
    const lost = [await examine(one, "beacon.axe-01"), await examine(one, "beacon.no-such")];
    return { lit, marked, inHand, lost };
  };
  const join = async (args = {}) => (await call("play_join", args)).value as Guest;
  const inTown = await play(await join(), await join());

  const axe = {
    targetId: "beacon.axe-01",
    name: "Axe",
    text: "A sharp axe with a red head. It has some weight to it. It is made of iron. It is newly ground. It feels dry. It feels cold. It reads: “Property of the light”",
    facts: [
      HEFT,
      learned("material", "It is made of iron."),
      learned("condition", "It is newly ground."),
      ...TOUCH,
      learned("writing", "It reads: “Property of the light”", ["sight"]),
    ],
  };
  const marked = {
    targetId: "beacon.desk",
    name: "Desk",
    text: `${DESK} It bears a deep mark. It feels dry. It feels cold.`,
    facts: [
      learned("material", "It is made of wood."),
      learned("condition", "It bears a deep mark."),
      ...TOUCH,
    ],
  };
  expect(inTown).toEqual({
    lit: [
      axe,
      // The runes are visible, but their meaning and the secret condition stay private.
      {
        targetId: "beacon.chair",
        name: "Chair",
        text: "A high-backed oak chair. It is made of wood. It feels dry. It feels cold. There is writing here you cannot read.",
        facts: [learned("material", "It is made of wood."), ...TOUCH],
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
        text: `${DESK} It is freshly planed. It feels dry. It feels cold.`,
        facts: [
          learned("material", "It is made of wood."),
          learned("condition", "It is freshly planed."),
          ...TOUCH,
        ],
      },
    ],
    // What one player did to it is so for the next.
    marked: [marked, marked],
    inHand: {
      targetId: "beacon.axe-01",
      name: "Axe",
      text: "It has some weight to it. It is made of iron. It is newly ground. It feels dry. It feels cold.",
      facts: [
        HEFT,
        learned("material", "It is made of iron.", ["touch"]),
        learned("condition", "It is newly ground.", ["touch"]),
        ...TOUCH,
      ],
    },
    // In the dark a thing that lies there is refused as one that is not there.
    lost: [UNKNOWN, UNKNOWN],
  });

  const mine = (await call("play_start", { entry: "invited" })).value;
  const friend = (await call("play_join", { invitation: mine.invitation })).value;
  expect(await play(mine, friend)).toEqual(inTown);
});

it.concurrent("is seen by whoever could see the player, characters included, and takes no time", {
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
  const join = async () => (await call("play_join")).value as Guest;
  const [looker, near, next] = [await join(), await join(), await join()];
  await call("go", { token: next.token, exit: "north" });
  const { events, read, replays } = journalOf(running);
  const post = poster(world.origin);
  const scope = await guestScope(world.origin, looker.token);
  const context = async () =>
    (
      await post(
        "/v1/runtime/visitors/state",
        { remember: false, version: 1, ...scope },
        looker.token,
      )
    )
      .json()
      .then((state) => (state as { command: Record<string, unknown> }).command);
  const named = async (target: string) => {
    const { body } = visitorRequest(scope as never, await context(), { kind: "examine", target });
    return (await post("/v1/runtime/commands", body, looker.token)).json();
  };
  const saw = async ({ token }: Guest) =>
    (await call("wait", { token })).value.items.filter(
      ({ category }: { category: string }) => category === "examine",
    );
  const { partitionRevision } = await context();
  const before = (await events()).length;

  const answer = await named("beacon.axe-01");
  const receipt = decodeVisitorReceipt(answer);
  expect(receipt.examined?.name).toBe("Axe");
  expect(receipt.examined?.facts[0]).toMatchObject({ fact: "mass", value: "weighty" });
  const { outcome } = (await call("attempt", { token: looker.token, text: WORDS })).value;
  expect(outcome).toMatchObject({
    status: "committed",
    text: `You look closely at Desk. ${DESK} It is freshly planed. It feels dry. It feels cold.`,
  });
  // Only the first reading changes knowledge. Neither examination moves the clock.
  const afterReading = { partitionRevision: String(BigInt(String(partitionRevision)) + 1n) };
  expect(await context()).toMatchObject(afterReading);
  expect(decodeVisitorReceipt(await named("beacon.axe-01")).simulationTime).toBe(
    receipt.simulationTime,
  );
  expect(await context()).toMatchObject(afterReading);
  expect(JSON.stringify(answer)).not.toContain("beacon.master");
  const seen = (thing: string) =>
    expect.objectContaining({
      text: `${visitor(looker.personaId).name} looks closely at ${thing}.`,
      personId: looker.personaId,
    });
  expect(await saw(near)).toEqual([seen("Axe"), seen("Desk"), seen("Axe")]);
  expect([await saw(next), await saw(looker)]).toEqual([[], []]);
  const looks = async (from: number) =>
    (await events()).slice(from).map(({ type, payload }) => ({
      type,
      payload:
        type === "person.learned"
          ? (decodeCanonicalNode(payload.kernelEvent) as { payload: object }).payload
          : payload,
    }));
  const look = (objectId: string) => ({
    type: "visitor.examined",
    payload: {
      objectId,
      spaceId: "beacon.hall",
      witnesses: expect.arrayContaining(["beacon.master"]),
    },
  });
  expect(await looks(before)).toEqual([
    look("beacon.axe-01"),
    {
      type: "person.learned",
      payload: {
        person: { kind: "persona", personaId: looker.personaId },
        knowHow: expect.stringMatching(/^writing-/),
        by: { kind: "read", objectId: "beacon.axe-01" },
        source: "read",
      },
    },
    look("beacon.desk"),
    look("beacon.axe-01"),
  ]);

  // What the player divided off or brought is named to those who can see it, never by its words.
  await call("carry", { token: looker.token, act: "pickup", thingId: "beacon.hammer" });
  const { thingId: coins } = (
    await call("action", {
      token: looker.token,
      kind: "amount-divide",
      objectId: "beacon.hammer",
      quantity: 4,
    })
  ).value.outcome;
  await call("say", { token: looker.token, text: "Hello." });
  const [guest] = await read(
    "SELECT tenant_id,world_id,principal_id FROM clockgrove.events WHERE event_type='VisitorSpeech'",
  );
  const item = randomUUID();
  await read(
    `INSERT INTO clockgrove.media_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
       VALUES ($1,$2,$3,$4,'photo','words','A pier in the rain.')`,
    [...Object.values(guest!), item],
    guest!.principal_id,
  );
  const { thingId: print } = (await call("bring", { token: looker.token, item })).value.outcome;
  for (const thingId of [coins, print]) {
    await call("carry", { token: looker.token, act: "drop", thingId });
    expect(decodeVisitorReceipt(await named(thingId)).examined?.targetId).toBe(thingId);
  }
  expect(await saw(near)).toEqual([seen("a few coins"), seen("Print")]);

  // Where it is dark nobody sees it, though they stand beside the player.
  await call("carry", { token: looker.token, act: "pickup", thingId: "beacon.axe-01" });
  await call("go", { token: looker.token, exit: "north" });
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

it.concurrent("tells a body that only hears nothing by sight, in the answer or the look beside it", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const hears = FACTS.map((each) =>
    each.fact === "senses" ? { ...each, value: ["hearing"] } : each,
  );
  const world = (facts: typeof FACTS) => lighthouse(onTestFinished, facts, {}, STACKS, [CORD]);
  const [{ call }, sighted] = await Promise.all([world(hears), world(FACTS)]);
  const [one, other] = [
    (await call("play_join")).value as Guest,
    (await call("play_join")).value as Guest,
  ];
  const strike = { toolId: "beacon.hammer", targetId: "beacon.desk", use: "strike" };
  await call("use", { token: other.token, ...strike });
  await call("say", { token: other.token, text: "Hello." });
  await call("emote", { token: other.token, text: "points at the deep mark" });
  const answer = (await call("examine", { token: one.token, target: "beacon.desk" })).value;
  const { outcome, look } = answer;
  expect(outcome.examined).toMatchObject({
    text: "You notice nothing more about it.",
    facts: [],
  });
  expect(JSON.stringify(look)).not.toContain("beacon.desk");
  // Nothing in the whole response is told by sight: not the mark, nor what another did in silence.
  expect(JSON.stringify(answer)).not.toMatch(/deep mark|bolted/u);
  expect(answer.speech).toEqual([line(other.personaId, "Hello.")]);
  /** What a player's look and close look tell of the twenty logs in their hands. */
  const holding = async (at: typeof call, token: string) => {
    const logs = "beacon.axe-01";
    const { look } = (await at("carry", { token, act: "pickup", thingId: logs })).value;
    const { outcome } = (await at("examine", { token, target: logs })).value;
    const amount = outcome.examined.facts.find(({ fact }: { fact: string }) => fact === "amount");
    return { counted: look.counted, makes: look.makes, amount: amount?.value };
  };
  expect(await holding(call, one.token)).toEqual({});
  const { token } = (await sighted.call("play_join")).value as Guest;
  expect(await holding(sighted.call, token)).toEqual({
    counted: [{ id: "beacon.axe-01", count: 20, unit: "logs" }],
    makes: [{ id: "cord", name: "A cord" }],
    amount: 20,
  });
  // They may still try, and are answered as anyone is.
  const cut = { kind: "amount-divide", objectId: "beacon.axe-01", quantity: 4 };
  const divided = (await call("action", { token: one.token, ...cut })).value;
  expect(divided.outcome.status).toBe("committed");
  expect(divided.look).not.toHaveProperty("counted");
  // Nor do they see another look closely.
  const { items } = (await call("wait", { token: other.token })).value;
  expect(items.filter(({ category }: { category: string }) => category === "examine")).toEqual([]);
});

it.concurrent("names what was divided off alike, one or two, to a body that cannot count it", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const hears = FACTS.map((each) =>
    each.fact === "senses" ? { ...each, value: ["hearing"] } : each,
  );
  const world = (facts: typeof FACTS) => lighthouse(onTestFinished, facts, {}, STACKS, [CORD]);
  /** One log, then two more, put down by another: how each is named, and what `log` finds. */
  const play = async ({ call }: Awaited<ReturnType<typeof world>>) => {
    const [cutter, other] = [
      (await call("play_join")).value as Guest,
      (await call("play_join")).value as Guest,
    ];
    const logs = "beacon.axe-01";
    await call("carry", { token: cutter.token, act: "pickup", thingId: logs });
    const told = [];
    const chosen = [];
    for (const quantity of [1, 2]) {
      const cut = { kind: "amount-divide", objectId: logs, quantity };
      const { outcome } = (await call("action", { token: cutter.token, ...cut })).value;
      chosen.push(outcome.text);
      const { thingId } = outcome;
      await call("carry", { token: cutter.token, act: "drop", thingId });
      const { outcome: near, look } = (
        await call("examine", { token: other.token, target: thingId })
      ).value;
      const byName = (await call("examine", { token: other.token, target: "log" })).value;
      told.push({
        look: look.things.find(({ id }: { id: string }) => id === thingId)?.name,
        examined: near.examined.name,
        log: byName.outcome.code ?? byName.outcome.examined.name,
      });
      await call("carry", { token: cutter.token, act: "pickup", thingId });
      await call("go", { token: cutter.token, exit: "north" });
      await call("carry", { token: cutter.token, act: "drop", thingId });
      await call("go", { token: cutter.token, exit: "south" });
    }
    const said = (await call("attempt", { token: cutter.token, text: CUT })).value;
    return { told, chosen, said: said.outcome.text };
  };
  const [unseen, seen] = await Promise.all(
    [hears, FACTS].map(async (facts) => play(await world(facts))),
  );
  const alike = { look: "logs", examined: "logs", log: "unknown-target" };
  expect(unseen!.told).toEqual([1, 2].map(() => ({ ...alike, look: undefined })));
  expect(seen!.told).toEqual([{ look: "log", examined: "log", log: "log" }, alike]);
  expect(seen!.chosen).toEqual([
    "You split off 1 log, leaving 19 logs.",
    "You split off 2 logs, leaving 17 logs.",
  ]);
  expect(seen!.said).toBe("You split off 4 logs, leaving 13 logs.");
  expect(unseen!.chosen).toEqual(["You divide some off.", "You divide some off."]);
  expect(unseen!.said).toBe("You divide some off.");
});

it.concurrent("keeps counting a pile found by touch under its own handle in the light", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  let handle = "";
  const pile = ({ spaces, entities }: Policy) => {
    // A hidden thing is known by its place in the pack's list.
    handle = `visitor-object-${entities.findIndex(({ id }) => id === "beacon.axe-01")}`;
    return {
      spaces: spaces.map((room) => (room.id === "beacon.hall" ? { ...room, dark: true } : room)),
      entities: entities.map((item) => {
        if (item.id === "beacon.hammer") return { ...item, light: { flame: true, heat: true } };
        return item.id === "beacon.axe-01"
          ? { ...item, discoverBy: "touch", group: "driftwood" }
          : item;
      }),
    };
  };
  const { call } = await lighthouse(onTestFinished, FACTS, pile, STACKS, [CORD]);
  const { token } = (await call("play_join")).value as Guest;
  const pickup = async (thingId: string) =>
    (await call("carry", { token, act: "pickup", thingId })).value;
  await pickup("beacon.hammer");
  await call("attempt", { token, text: FEEL });
  const { look: dark } = await pickup(handle);
  const { outcome: byTouch } = (await call("examine", { token, target: handle })).value;
  const amount = byTouch.examined.facts.find(({ fact }: { fact: string }) => fact === "amount");
  expect(amount.value).toBe(20);
  expect(dark.counted).toEqual([{ id: handle, count: 20, unit: "logs" }]);
  expect(dark.makes).toEqual([{ id: "cord", name: "A cord" }]);

  await call("attempt", { token, text: KINDLE });
  const { outcome, look } = (await call("examine", { token, target: handle })).value;
  expect(look.place.name).toBe("Lighthouse hall");
  expect(outcome.examined.facts).toContainEqual(
    expect.objectContaining({ fact: "amount", value: 20 }),
  );
  expect(look.counted).toEqual([{ id: handle, count: 20, unit: "logs" }]);
  expect(look.makes).toEqual([{ id: "cord", name: "A cord" }]);
  expect(JSON.stringify([dark, look])).not.toContain("beacon.axe-01");
});
