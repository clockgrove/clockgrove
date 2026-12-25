// test-tier: 0
// test-seconds: 20
// test-claim: With the model stubbed to pick each family's act in turn, a guest's own words in a
//   shared world become that one named act and nothing more, recorded and replayed with no model;
//   words that fit none are refused with what they could try, at no cost in time.

import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { VisitorFamilyId } from "../../../packages/application/src/visitor/family.js";
import { visitorFamilies } from "../../../packages/application/src/visitor/registered.js";
import { visitorRequest } from "../../../packages/client/src/index.js";
import type { RefereeScript } from "../local/referee-decisions.js";
import {
  disclosure,
  guestScope,
  guestWorlds,
  journalOf,
  pair,
  poster,
  type World,
} from "./guest-shared-world.js";
import { STILE, wickerfold } from "./wickerfold-world.js";

const tallowmere = fileURLToPath(new URL("../../../worlds/tallowmere", import.meta.url));
const PHOTO = "0b1f3c52-6a4e-4f0e-9d0a-5f4c1f6f2a11";
const act = (kind: string, operands: object = {}, answers?: Readonly<Record<string, string>>) => ({
  kind: "act" as const,
  act: { kind, ...operands },
  ...(answers && { answers }),
});
/** The digits of an amount, lowest first, as the questions about the act's `field`th blank ask. */
const digits = (field: number, amount: number, places: number) =>
  Object.fromEntries(
    Array.from({ length: places }, (_, place) => [
      `a${field}_${place}`,
      String(Math.floor(amount / 10 ** place) % 10),
    ]),
  );
/** The first question's answer is told apart, as the gateway asks it apart. */
const blanks = (answers: Readonly<Record<string, string>>) => {
  const [[_name, first], ...rest] = Object.entries(answers) as [
    [string, string],
    ...[string, string][],
  ];
  return { first, ...Object.fromEntries(rest) };
};
/** What a wide-open number, such as what a trade asks for, is told in. */
const ANY = String(Number.MAX_SAFE_INTEGER).length;

interface Case {
  readonly words: string;
  /** What the stub picks: an act of the list, or the step's own strike. */
  readonly picks: Extract<RefereeScript[string], { readonly kind: string }>;
  /** The act with what it took from the words, when it took any. */
  readonly became?: object;
  /** Every event the act records, and what of each payload tells it from another act's. */
  readonly records: readonly { readonly type: string; readonly payload: object }[];
  /** What time the act passes, and no more: the world's own events stand among what it records. */
  readonly passesTime?: number;
  /** The words go on a thing, so no record of the attempt or its act may hold them. */
  readonly apart?: true;
}

/** What the pack's author put on a thing players can carry. */
const SKETCH = "A whale, drawn in tar.";
const NOTE = "Rosebud behind the lamp";
/** One act of every family; those of the lighthouse come in the order one guest can do them. */
const lighthouse = {
  bringing: {
    words: "I pull the holiday snap out of my coat.",
    picks: act("bring", { item: PHOTO }),
    records: [{ type: "visitor.brought", payload: { mediaId: PHOTO } }],
  },
  marking: {
    words: `I scribble ${NOTE} across my snap.`,
    picks: act("write", { target: "*" }, blanks({ a0_first: "3", a0_last: "6" })),
    became: { kind: "write", target: expect.any(String) },
    records: [{ type: "visitor.written", payload: { mediaId: PHOTO } }],
    apart: true,
  },
  attempting: {
    words: "I scratch a tally into the desk.",
    picks: { kind: "mark", grade: 1, ...pair },
    records: [{ type: "visitor.referee", payload: { outcome: { changed: true, mark: 1 } } }],
  },
  examining: {
    words: "What is that desk made of?",
    picks: act("examine", {}, { first: "5" }),
    became: { kind: "examine", target: "beacon.desk" },
    records: [{ type: "visitor.examined", payload: { objectId: "beacon.desk" } }],
  },
  using: {
    words: "Whack the glass with that hammer!",
    picks: act("use", { toolId: "beacon.hammer", targetId: "beacon.glass", use: "strike" }),
    records: [{ type: "visitor.use", payload: { targetId: "beacon.glass" } }],
  },
  carrying: {
    words: "The red axe is coming with me.",
    picks: act("pickup", { objectId: "beacon.axe-01" }),
    records: [
      {
        type: "visitor.mobility",
        payload: { action: { kind: "pickup", objectId: "beacon.axe-01" } },
      },
    ],
  },
  amounts: {
    words: "Eight of these I bundle on their own.",
    picks: act("amount-divide", { objectId: "beacon.axe-01" }, blanks(digits(0, 8, 2))),
    became: { kind: "amount-divide", objectId: "beacon.axe-01", quantity: 8 },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "amounts", changes: [{ payload: { quantity: 8 } }] } },
      },
      // The part stays in the hands the whole was in.
      { type: "visitor.mobility", payload: { action: { kind: "pickup" } } },
    ],
  },
  tending: {
    words: "Keeper, have a look at this axe.",
    picks: act("show", { toolId: "beacon.axe-01", targetId: "beacon.master" }),
    records: [{ type: "visitor.use", payload: { targetId: "beacon.master", use: "show" } }],
  },
  asking: {
    words: "Keeper, would you mind that chair for me?",
    picks: act("ask", { characterId: "beacon.master", act: "take", thingId: "beacon.chair" }),
    records: [
      {
        type: "visitor.mobility",
        payload: { asked: "beacon.master", action: { kind: "give", objectId: "beacon.chair" } },
      },
    ],
  },
  lifting: {
    words: "Keeper, take one end of that hammer with me.",
    picks: act("lift", { objectId: "beacon.hammer", personId: "beacon.master" }),
    // It takes three, so both have agreed and it stays down.
    records: [
      { type: "lift.asked", payload: {} },
      { type: "lift.answered", payload: {} },
    ],
  },
  knowing: {
    words: "Is there anything scratched on that desk worth learning?",
    picks: act("read", { objectId: "beacon.desk" }),
    records: [{ type: "person.learned", payload: {} }],
  },
  putting: {
    words: "Stow it in the sea chest.",
    picks: act("put", { objectId: "beacon.axe-01", containerId: "beacon.chest" }),
    records: [{ type: "visitor.mobility", payload: { action: { kind: "placeInContainer" } } }],
  },
  playing: {
    words: "What is on that tape?",
    picks: act("play", { target: "beacon.chest" }),
    records: [{ type: "visitor.media", payload: { objectId: "beacon.chest" } }],
  },
  sensing: {
    words: "Let me get a flame going in that glass.",
    picks: act("light", { target: "beacon.glass" }),
    records: [{ type: "visitor.sense", payload: { kind: "light-changed", burning: true } }],
  },
  sounding: {
    words: "Rap on the desk, shave and a haircut.",
    picks: act("knock", {}, { first: "none" }),
    records: [{ type: "visitor.sound", payload: { kind: "knock", lengthMs: 2000 } }],
  },
  speech: {
    words: "Evening, all. Is the kettle on?",
    picks: act("say"),
    records: [
      { type: "VisitorSpeech", payload: { kind: "say", text: "Evening, all. Is the kettle on?" } },
    ],
  },
  games: {
    words: "Right, who can sit still the longest?",
    picks: act("game-start", { game: "vigil" }),
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "game-start", gameId: "game-1", game: "vigil", begins: true } },
      },
    ],
  },
  moving: {
    words: "Off to see the charts.",
    picks: act("move", { exit: "north" }),
    records: [
      { type: "VisitorTransition", payload: { spaceId: "beacon.gallery" } },
      // The print they brought, and what they divided off, go with them.
      { type: "visitor.mobility", payload: { action: { kind: "crossSpace" } } },
    ],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;
/** Once the keeper has been sent on an errand. */
const errand = {
  ordering: {
    words: "Keeper, where are you off to?",
    picks: act("question", { characterId: "beacon.master" }),
    records: [{ type: "order.held", payload: {} }],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;
const TEAR = "I rip my snap to shreds.";
const town = {
  commons: {
    words: "I could knock up a lamp from that clay.",
    picks: act("make", { recipeId: "lamp" }),
    records: [{ type: "visitor.commons", payload: { fact: { action: "make", recipeId: "lamp" } } }],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;
/** A world whose time moves with play: only there may someone wait. */
const paced = {
  waiting: {
    words: "I'll just sit here for twenty minutes.",
    picks: act("wait", {}, blanks(digits(0, 20, 4))),
    became: { kind: "wait", minutes: 20 },
    records: [{ type: "ClockPolicyChanged", payload: {} }],
    passesTime: 20 * 60_000,
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;
/** A claimed bed's can holds ten. */
const WATER_PLACES = 2;
const farm = {
  plots: {
    words: "This bed by the stile is mine now.",
    picks: act("plot-claim", { plotId: STILE }),
    records: [
      { type: "visitor.commons", payload: { fact: { action: "plot-claim", plotId: STILE } } },
    ],
  },
  trades: {
    words: "Bettany, one of my water for four of your cress?",
    picks: act(
      "trade-offer",
      { to: "wick.bettany", give: "water", want: "food" },
      blanks({ ...digits(0, 1, WATER_PLACES), ...digits(1, 4, ANY) }),
    ),
    became: {
      kind: "trade-offer",
      to: "wick.bettany",
      give: "water",
      want: "food",
      giveQuantity: 1,
      wantQuantity: 4,
    },
    records: [
      {
        type: "visitor.commons",
        payload: {
          fact: {
            action: "trade-offer",
            offer: { give: { kind: "water", quantity: 1 }, want: { kind: "food", quantity: 4 } },
          },
        },
      },
    ],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;
/** What no words become: only the player's client may say how a test of skill went. */
const WORDLESS: readonly VisitorFamilyId[] = ["trying"];

/** Acts that take words of the player's own, on a plot of Tallowmere's that they own. */
const LOT = "tallowmere.lot-2";
const BUILD = "I build the Snug, a warm nook, by the low door and back by the green door.";
const building = {
  claim: {
    words: "This plot is mine.",
    picks: act("claim"),
    records: [{ type: "visitor.commons", payload: { fact: { action: "claim" } } }],
  },
  build: {
    words: BUILD,
    picks: act(
      "build",
      {},
      blanks({
        a0_first: "10",
        a0_last: "11",
        a1_first: "16",
        a1_last: "17",
        a2_first: "3",
        a2_last: "4",
        a3_first: "5",
        a3_last: "7",
      }),
    ),
    became: {
      kind: "build",
      exit: "low door",
      returnExit: "green door",
      name: "the Snug",
      description: "a warm nook",
    },
    records: [
      {
        type: "visitor.commons",
        payload: {
          fact: {
            action: "build",
            spaceId: LOT,
            exit: "low door",
            returnExit: "green door",
            name: "the Snug",
            description: "a warm nook",
          },
        },
      },
    ],
  },
  describe: {
    words: "Call the Snug the Den, a cold cave.",
    picks: act(
      "describe",
      { spaceId: LOT },
      blanks({ a0_first: "4", a0_last: "5", a1_first: "6", a1_last: "8" }),
    ),
    became: { kind: "describe", spaceId: LOT, name: "the Den", description: "a cold cave" },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "describe", name: "the Den", description: "a cold cave" } },
      },
    ],
  },
  name: {
    words: "My lamp is Wick, small and bright.",
    picks: act(
      "name",
      { objectId: "made-1" },
      blanks({ a0_first: "4", a0_last: "4", a1_first: "5", a1_last: "7" }),
    ),
    became: { kind: "name", objectId: "made-1", name: "Wick", description: "small and bright" },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "name", name: "Wick", description: "small and bright" } },
      },
    ],
  },
  leave: {
    words: "Goodbye, I am done with this place.",
    picks: act("leave"),
    records: [{ type: "VisitorTransition", payload: { kind: "left" } }],
  },
} satisfies Readonly<Record<string, Case>>;

/** Who may come into the room they built: a friend beside them, then nobody. */
const inviting = (friend: unknown) =>
  ({
    invite: {
      words: "My friend may come into the Den.",
      picks: act("access", { spaceId: LOT, entry: "invited" }, blanks({ a0_0: "yes" })),
      became: { kind: "access", spaceId: LOT, entry: "invited", admit: friend },
      records: [
        {
          type: "visitor.commons",
          payload: { fact: { action: "access", spaceId: LOT, admitted: [friend] } },
        },
      ],
    },
    revoke: {
      words: "Nobody is invited into the Den any more.",
      picks: act("access", { spaceId: LOT, entry: "invited", admit: "" }),
      records: [
        {
          type: "visitor.commons",
          payload: { fact: { action: "access", spaceId: LOT, entry: "invited", admitted: [] } },
        },
      ],
    },
  }) satisfies Readonly<Record<string, Case>>;

/** Whose a thing is matters once someone else has been in the world. */
const shared = {
  owning: {
    words: "This bundle is mine, and nobody else's.",
    picks: act("own-claim", { objectId: "*" }),
    became: { kind: "own-claim", objectId: expect.any(String) },
    records: [
      {
        type: "visitor.commons",
        payload: {
          fact: { action: "own-pass", by: "claim", from: null, owner: { kind: "persona" } },
        },
      },
    ],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;

/** Two of the four things a helper may be let do, and no more. */
const help = {
  allow: {
    words: "Friend, water and harvest my bed while I am away.",
    picks: act(
      "plot-allow",
      { plotId: STILE, personaId: "*" },
      blanks({ a0_0: "no", a0_1: "yes", a0_2: "no", a0_3: "yes" }),
    ),
    became: {
      kind: "plot-allow",
      plotId: STILE,
      personaId: expect.any(String),
      uses: "harvest,water",
    },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "plot-allow", uses: ["harvest", "water"] } },
      },
    ],
  },
} satisfies Readonly<Record<string, Case>>;

const NONE = "I turn the lighthouse into a swan.";
const STORE = "Let me into the oil store.";
const ONCE = "Hello again!";
const TALK = "Bettany, how is your bed doing?";
const OVER = "Bettany, two hundred and three of my water for four of your cress?";
const UNSAID = "I build a room here.";
const UNSAID_BLANKS = ["a0_last", ...[1, 2, 3].flatMap((at) => [`a${at}_first`, `a${at}_last`])];
const script = Object.fromEntries(
  Object.values({
    ...lighthouse,
    ...errand,
    ...town,
    ...paced,
    ...farm,
    ...building,
    ...inviting(""),
    ...shared,
    ...help,
  }).map(({ words, picks }) => [words, picks]),
);
const refereeScript: RefereeScript = {
  ...script,
  [NONE]: { kind: "none" },
  [TEAR]: act("tear", { target: "*" }),
  [STORE]: act("move", { exit: "east" }),
  // A second consultation would be refused.
  [ONCE]: [act("say"), { refused: "referee-budget" }],
  [TALK]: act("talk", { to: "wick.bettany" }),
  // The amount has more digits than any they could give: its last alone would be a smaller trade.
  [OVER]: act(
    "trade-offer",
    { to: "wick.bettany", give: "water", want: "food" },
    blanks({ ...digits(0, 3, WATER_PLACES), a0_1: "longer", ...digits(1, 4, ANY) }),
  ),
  [UNSAID]: act(
    "build",
    {},
    { first: "none", ...Object.fromEntries(UNSAID_BLANKS.map((name) => [name, "none"])) },
  ),
};

/** Says each case's words in turn: each becomes its own family's one act, and nothing else. */
async function sayEach(world: World, token: string, cases: Readonly<Record<string, Case>>) {
  const { events, read } = journalOf(world);
  const now = async () =>
    Number(
      (await read("SELECT simulation_time FROM clockgrove.partition_states"))[0]!.simulation_time,
    );
  for (const [family, one] of Object.entries(cases)) {
    const { words, picks, became, records, passesTime, apart } = one;
    const before = (await events()).length;
    const from = passesTime === undefined ? 0 : await now();
    const { structured } = await world.call("shared_attempt", { token, text: words });
    expect(structured, `${family}: ${JSON.stringify(structured)}`).toMatchObject({
      outcome: { status: "committed", ruling: { changed: true, disclosure } },
    });
    const since = (await events()).slice(before);
    // Choosing the act took nothing: only the act itself did.
    if (passesTime !== undefined) expect((await now()) - from, family).toBe(passesTime);
    const recorded = passesTime
      ? since.filter(({ command }) => String(command).endsWith(":act"))
      : since;
    expect(recorded, family).toMatchObject(records);
    if (picks.kind !== "act") continue;
    expect(structured).toMatchObject({ outcome: { ruling: { act: became ?? picks.act } } });
    // The choice is kept with the attempt, whose own command recorded nothing in the world.
    const command = String(recorded[0]!.command);
    expect(command).toMatch(/:act$/u);
    const [kept] = await read(
      "SELECT inputs->'referee' AS referee FROM clockgrove.authority_decisions WHERE command_id=$1",
      [command.slice(0, -":act".length)],
    );
    expect(kept?.referee).toMatchObject({ chosen: became ?? picks.act });
    expect(kept?.referee.action).toBe(apart ? undefined : words);
  }
}

it("turns a guest's own words into one act of every family, or none", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  expect(
    [
      ...Object.keys({ ...lighthouse, ...errand, ...town, ...paced, ...farm, ...shared }),
      ...WORDLESS,
    ].sort(),
  ).toEqual(visitorFamilies.map(({ id }) => id).sort());
  for (const family of visitorFamilies.filter(({ id }) => WORDLESS.includes(id)))
    expect(family.offers({} as never), family.id).toEqual([]);
  const start = await guestWorlds(onTestFinished);
  const market = start("market", true, tallowmere, { refereeScript });
  const green = start("green", true, wickerfold, { refereeScript });
  const slow = start("slow", true, undefined, { refereeScript, time: "play" });
  const world = await start("hall", true, undefined, {
    refereeScript,
    stacks: { "axe-01": ["log", 20] },
    facts: [{ subject: "beacon.hammer", fact: "people", value: 3 }],
    policy: (policy) => ({
      games: [
        {
          id: "vigil",
          name: "Vigil",
          about: "Sit out the night.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          endings: [
            {
              id: "dawn",
              name: "Dawn",
              how: "A year goes by.",
              says: "The vigil is over.",
              when: { is: "elapsed", ms: 31_536_000_000 },
              result: "win",
            },
          ],
        },
      ],
      knowHow: [
        {
          id: "knots",
          name: "tying knots",
          opens: [{ use: "pry", targetId: "beacon.chest" }],
          readIn: ["beacon.desk"],
        },
      ],
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
      entities: policy.entities.map((item) =>
        item.id === "beacon.chest"
          ? { ...item, media: { kind: "recording", transcript: "Day nine. Fog." } }
          : item.id === "beacon.axe-01"
            ? { ...item, media: { kind: "photograph", description: SKETCH } }
            : item.id === "beacon.glass"
              ? { ...item, light: true }
              : item.id === "beacon.master"
                ? { ...item, manner: { heeds: ["go", "take", "drop", "lift"] } }
                : item,
      ),
    }),
  });
  const { call } = world;
  const { token } = (await call("shared_join")).value;
  const { events, head, read, replays } = journalOf(world);
  // The guest passed a photo at the media desk, whose row only they may write.
  await call("shared_say", { token, text: "Hello." });
  const [guest] = await read(
    "SELECT tenant_id,world_id,principal_id FROM clockgrove.events WHERE event_type='VisitorSpeech'",
  );
  await read(
    `INSERT INTO clockgrove.media_desk_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
       VALUES ($1,$2,$3,$4,'photo','words','A pier in the rain.')`,
    [...Object.values(guest!), PHOTO],
    guest!.principal_id,
  );

  // Words that fit nothing change nothing and take no time; the answer names what is open.
  const still = await head();
  const looked = (await call("shared_look", { token })).value;
  const none = (await call("shared_attempt", { token, text: NONE })).value;
  expect(none.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: expect.stringMatching(
      /^Nothing you can do here matches that\. You could .+; or .+\.$/u,
    ),
  });
  expect(looked).toMatchObject(none.look);
  // An act keeps its own rules: a way that is closed to a named move is closed to words.
  const closed = (await call("shared_attempt", { token, text: STORE })).value;
  expect(closed.outcome).toEqual({
    status: "refused",
    code: "entry-denied",
    reason: "Only lighthouse staff may enter the oil store.",
  });
  expect(await head()).toEqual(still);

  const { moving, ...here } = lighthouse;
  await sayEach(world, token, here);
  // The keeper goes nowhere while they are about to lift something, or with the chair in their arms.
  await call("shared_commons", { token, kind: "let-go" });
  const keeper = { token, characterId: "beacon.master" };
  await call("shared_ask", { ...keeper, act: "drop", thingId: "beacon.chair" });
  const sent = await call("shared_order", {
    ...keeper,
    act: "send",
    place: "beacon.gallery",
    task: "find",
    thing: "beacon.chair",
  });
  expect(sent.value.outcome).toMatchObject({ status: "committed" });
  await sayEach(world, token, errand);
  await sayEach(world, token, { moving });
  // What they wrote is on the print and in no record, and goes with it when their words tear it up.
  const brought = (await events()).find(({ type }) => type === "visitor.brought");
  const print = { token, target: brought!.payload.objectId };
  expect((await call("shared_play", print)).value.media.words).toBe(
    `Written on it: “${NOTE}”\nA pier in the rain.`,
  );
  const recorded = `SELECT count(*)::int AS holding FROM clockgrove.command_receipts AS r
    LEFT JOIN clockgrove.events AS e USING (tenant_id,command_id)
    LEFT JOIN clockgrove.authority_decisions AS d USING (tenant_id,command_id)
    WHERE concat(convert_from(r.command_bytes,'UTF8'),r::text,e::text,d::text) LIKE $1`;
  // The words they said aloud are found where a writing's are not.
  expect(await read(recorded, ["%kettle%"], guest!.principal_id)).not.toEqual([{ holding: 0 }]);
  for (const part of [NOTE, "Rosebud"])
    expect(await read(recorded, [`%${part}%`], guest!.principal_id)).toEqual([{ holding: 0 }]);
  // Words that would tear it up are only warned of: it is torn by naming the thing on the player's yes.
  const warned = (await call("shared_attempt", { token, text: TEAR })).value.outcome;
  expect(warned).toMatchObject({ status: "refused", code: "confirmation-required" });
  expect((await call("shared_play", print)).value.media.words).toContain(NOTE);
  const tear = await call("shared_tear", { ...print, confirm: warned.confirm });
  expect(tear.value.outcome.status).toBe("committed");
  expect((await call("shared_play", print)).value.outcome.code).toBe("unplayable");

  // With someone else in the world, the part they divided off can be claimed as their own.
  await call("shared_join");
  await sayEach(world, token, shared);

  // The same attempt sent again answers from its receipts: the model is not asked a second time.
  const scope = await guestScope(world.world.origin, token);
  const post = poster(world.world.origin);
  const context = await post("/v1/runtime/visitors/context", { version: 1, ...scope }, token);
  const { body } = visitorRequest(scope as never, (await context.json()) as never, {
    kind: "referee",
    action: ONCE,
  });
  const [first, again] = [
    await post("/v1/runtime/commands", body, token),
    await post("/v1/runtime/commands", body, token),
  ];
  expect(first.status).toBe(200);
  expect(await again.json()).toEqual(await first.json());
  const said = (await events()).filter(({ payload }) => payload.text === ONCE);
  expect(said).toMatchObject([{ type: "VisitorSpeech" }]);
  await replays();

  // A world started from the town's pack takes the same words, by the same step.
  const mine = (await call("start_world", { key: "mine" })).value;
  expect(mine.world.worldId).not.toBe(world.world.scope.worldId);
  // Its author's picture is torn up there by whoever holds it, and is no player's to write on.
  const own = { token: mine.token, target: "beacon.axe-01" };
  await call("shared_carry", { token: mine.token, act: "pickup", thingId: own.target });
  const refused = (await call("shared_write", { ...own, text: NOTE })).value.outcome;
  expect(refused).toMatchObject({ code: "not-media", reason: expect.stringContaining("a player") });
  const viewed = (await call("shared_play", own)).value;
  expect(viewed.media.words).toBe(SKETCH);
  const open = async () => {
    const event = { version: 1, ...scope, ...mine.world, event: viewed.outcome.eventId };
    return (await post("/v1/runtime/media/open", event, mine.token)).status;
  };
  expect(await open()).toBe(200);
  const loss = (await call("shared_tear", own)).value.outcome;
  expect(loss.reason).toContain("nobody in this world can view or play it again");
  const torn = (await call("shared_tear", { ...own, confirm: loss.confirm })).value.outcome;
  expect(torn.status).toBe("committed");
  expect(await open()).toBe(404);
  expect((await call("shared_play", own)).value.outcome.code).toBe("unplayable");
  const { words, picks } = lighthouse.moving;
  const went = (await call("shared_attempt", { token: mine.token, text: words })).value;
  expect(went).toMatchObject({
    outcome: { status: "committed", ruling: { act: picks.act, disclosure } },
    look: { place: { id: "beacon.gallery" } },
  });

  const guild = await market;
  const maker = (await guild.call("shared_join")).value.token;
  await sayEach(guild, maker, town);
  for (const exit of ["yard", "east plot"]) await guild.call("shared_go", { token: maker, exit });
  const { claim, leave, ...composed } = building;
  await sayEach(guild, maker, { claim });
  // Words that fit an act but leave out what it takes do nothing, and the answer says what to add.
  const before = await journalOf(guild).head();
  const unsaid = (await guild.call("shared_attempt", { token: maker, text: UNSAID })).value;
  expect(unsaid.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: expect.stringMatching(/leave something out\. .*the name of the new room; and what/u),
  });
  expect(await journalOf(guild).head()).toEqual(before);
  // A way already called what a stand-in might be leaves building open.
  const named = await guild.call("shared_commons", {
    token: maker,
    kind: "build",
    exit: "a way in",
    returnExit: "out",
    name: "Shed",
    description: "A bare shed.",
  });
  expect(named.value.outcome).toMatchObject({ status: "committed" });
  await sayEach(guild, maker, composed);
  // An invitation is given to someone here, and taken back once they have gone.
  const friend = (await guild.call("shared_join")).value;
  const { invite, revoke } = inviting(friend.personaId);
  for (const exit of ["yard", "east plot"])
    await guild.call("shared_go", { token: friend.token, exit });
  await sayEach(guild, maker, { invite });
  await guild.call("shared_leave", { token: friend.token });
  await sayEach(guild, maker, { revoke, leave });
  await journalOf(guild).replays();

  const unhurried = await slow;
  await sayEach(unhurried, (await unhurried.call("shared_join")).value.token, paced);

  const lane = await green;
  const farmer = (await lane.call("shared_join")).value;
  await sayEach(lane, farmer.token, farm);
  const kept = await journalOf(lane).head();
  const over = (await lane.call("shared_attempt", { token: farmer.token, text: OVER })).value;
  expect(over.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: expect.stringMatching(/ask for too much\. .*how much water they offer.*, 10 at most/u),
  });
  expect(await journalOf(lane).head()).toEqual(kept);
  await lane.call("shared_join");
  await sayEach(lane, farmer.token, help);
  const talked = (await lane.call("shared_attempt", { token: farmer.token, text: TALK })).value;
  expect(talked.outcome).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "talk", to: "wick.bettany" } },
    reply: { speaker: { id: "wick.bettany" }, text: expect.any(String) },
  });
  await journalOf(lane).replays();
});
