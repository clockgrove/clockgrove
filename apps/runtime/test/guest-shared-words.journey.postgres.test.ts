// test-tier: 0
// test-seconds: 20
// test-claim: With the model stubbed to pick each family's act in turn, a guest's own words in a
//   shared world become that one named act and nothing more, recorded and replayed with no model;
//   words that fit none are refused with what they could try, at no cost in time.

import { fileURLToPath } from "node:url";
import { decodeOpaqueId, decodePrivacyCeiling, PRIVACY_CATEGORIES } from "@clockgrove/contracts";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import type { VisitorFamilyId } from "../../../packages/application/src/visitor/family.js";
import { visitorFamilies } from "../../../packages/application/src/visitor/registered.js";
import { visitorRequest } from "../../../packages/client/src/index.js";
import type { RefereeScript } from "../local/referee-decisions.js";
import {
  disclosure,
  guestScope,
  guestWorlds,
  pair,
  poster,
  type World,
} from "./guest-shared-world.js";
import { STILE, wickerfold } from "./wickerfold-world.js";

const tallowmere = fileURLToPath(new URL("../../../worlds/tallowmere", import.meta.url));
const PHOTO = "0b1f3c52-6a4e-4f0e-9d0a-5f4c1f6f2a11";
const act = (kind: string, operands: object = {}) => ({
  kind: "act" as const,
  act: { kind, ...operands },
});

interface Case {
  readonly words: string;
  /** What the stub picks: an act of the list, or the step's own strike. */
  readonly picks: Extract<RefereeScript[string], { readonly kind: string }>;
  /** Every event the act records, and what of each payload tells it from another act's. */
  readonly records: readonly { readonly type: string; readonly payload: object }[];
}

/** One act of every family; those of the lighthouse come in the order one guest can do them. */
const lighthouse = {
  bringing: {
    words: "I pull the holiday snap out of my coat.",
    picks: act("bring", { item: PHOTO }),
    records: [{ type: "visitor.brought", payload: { mediaId: PHOTO } }],
  },
  attempting: {
    words: "I scratch a tally into the desk.",
    picks: { kind: "mark", grade: 1, ...pair },
    records: [{ type: "visitor.referee", payload: { outcome: { changed: true, mark: 1 } } }],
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
  speech: {
    words: "Evening, all. Is the kettle on?",
    picks: act("say"),
    records: [
      { type: "VisitorSpeech", payload: { kind: "say", text: "Evening, all. Is the kettle on?" } },
    ],
  },
  moving: {
    words: "Off to see the charts.",
    picks: act("move", { exit: "north" }),
    records: [
      { type: "VisitorTransition", payload: { spaceId: "beacon.gallery" } },
      // The print they brought goes with them.
      { type: "visitor.mobility", payload: { action: { kind: "crossSpace" } } },
    ],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;
const town = {
  commons: {
    words: "I could knock up a lamp from that clay.",
    picks: act("make", { recipeId: "lamp" }),
    records: [{ type: "visitor.commons", payload: { fact: { action: "make", recipeId: "lamp" } } }],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;
const farm = {
  plots: {
    words: "This bed by the stile is mine now.",
    picks: act("plot-claim", { plotId: STILE }),
    records: [
      { type: "visitor.commons", payload: { fact: { action: "plot-claim", plotId: STILE } } },
    ],
  },
  trades: {
    words: "Bettany, two of my water for one of your cress?",
    picks: act("trade-offer", {
      to: "wick.bettany",
      give: "water",
      giveQuantity: 2,
      want: "food",
      wantQuantity: 1,
    }),
    records: [{ type: "visitor.commons", payload: { fact: { action: "trade-offer" } } }],
  },
} satisfies Partial<Record<VisitorFamilyId, Case>>;

const NONE = "I turn the lighthouse into a swan.";
const STORE = "Let me into the oil store.";
const ONCE = "Hello again!";
const TALK = "Bettany, how is your bed doing?";
const script = Object.fromEntries(
  Object.values({ ...lighthouse, ...town, ...farm }).map(({ words, picks }) => [words, picks]),
);
const refereeScript: RefereeScript = {
  ...script,
  [NONE]: { kind: "none" },
  [STORE]: act("move", { exit: "east" }),
  // A second consultation would be refused.
  [ONCE]: [act("say"), { refused: "referee-budget" }],
  [TALK]: act("talk", { to: "wick.bettany" }),
};

/** What a world's own database and its owner's journal hold. */
function journalOf({ world, fixture }: World) {
  const read = async (sql: string, values: unknown[] = [], as = world.owner.principalId) => {
    const authorization = {
      tenantId: decodeOpaqueId(world.scope.tenantId, "TenantId"),
      principalId: decodeOpaqueId(as, "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: [...PRIVACY_CATEGORIES],
      }),
    };
    const client = fixture!.runtime;
    const { rows } = await withClientTransaction(client, { authorization }, () =>
      client.query(sql, values),
    );
    return rows as Record<string, any>[];
  };
  const journal = async (body: object) =>
    (await poster(world.origin)(
      "/v1/runtime/journal",
      { schemaVersion: 1, ...world.scope, ...body },
      world.owner.credential,
    ).then((response) => response.json())) as Record<string, any>;
  return {
    read,
    events: () =>
      read(
        "SELECT event_type AS type,command_id AS command,payload FROM clockgrove.events ORDER BY journal_position",
      ),
    head: async () => (await journal({})).journalHead,
    replays: async () => {
      const { replay } = await journal({ replayTo: (await journal({})).journalHead });
      expect(replay).toMatchObject({ status: "replayed", matchesLive: true });
    },
  };
}

/** Says each case's words in turn: each becomes its own family's one act, and nothing else. */
async function sayEach(world: World, token: string, cases: Readonly<Record<string, Case>>) {
  const { events, read } = journalOf(world);
  for (const [family, { words, picks, records }] of Object.entries(cases)) {
    const before = (await events()).length;
    const { structured } = await world.call("shared_attempt", { token, text: words });
    expect(structured, family).toMatchObject({
      outcome: { status: "committed", ruling: { changed: true, disclosure } },
    });
    const recorded = (await events()).slice(before);
    expect(recorded, family).toMatchObject(records);
    if (picks.kind !== "act") continue;
    expect(structured).toMatchObject({ outcome: { ruling: { act: picks.act } } });
    // The choice is kept with the attempt, whose own command recorded nothing in the world.
    const command = String(recorded[0]!.command);
    expect(command).toMatch(/:act$/u);
    const [kept] = await read(
      "SELECT inputs->'referee' AS referee FROM clockgrove.authority_decisions WHERE command_id=$1",
      [command.slice(0, -":act".length)],
    );
    expect(kept?.referee).toMatchObject({ action: words, chosen: picks.act });
  }
}

it("turns a guest's own words into one act of every family, or none", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  expect(Object.keys({ ...lighthouse, ...town, ...farm }).sort()).toEqual(
    visitorFamilies.map(({ id }) => id).sort(),
  );
  const start = await guestWorlds(onTestFinished);
  const market = start("market", true, tallowmere, { refereeScript });
  const green = start("green", true, wickerfold, { refereeScript });
  const world = await start("hall", true, undefined, {
    refereeScript,
    policy: (policy) => ({
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
      entities: policy.entities.map((item) =>
        item.id === "beacon.chest"
          ? { ...item, media: { kind: "recording", transcript: "Day nine. Fog." } }
          : item.id === "beacon.glass"
            ? { ...item, light: true }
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

  await sayEach(world, token, lighthouse);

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
  const { words, picks } = lighthouse.moving;
  const went = (await call("shared_attempt", { token: mine.token, text: words })).value;
  expect(went).toMatchObject({
    outcome: { status: "committed", ruling: { act: picks.act, disclosure } },
    look: { place: { id: "beacon.gallery" } },
  });

  const guild = await market;
  await sayEach(guild, (await guild.call("shared_join")).value.token, town);
  await journalOf(guild).replays();

  const lane = await green;
  const farmer = (await lane.call("shared_join")).value;
  await sayEach(lane, farmer.token, farm);
  const talked = (await lane.call("shared_attempt", { token: farmer.token, text: TALK })).value;
  expect(talked.outcome).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "talk", to: "wick.bettany" } },
    reply: { speaker: { id: "wick.bettany" }, text: expect.any(String) },
  });
  await journalOf(lane).replays();
});
