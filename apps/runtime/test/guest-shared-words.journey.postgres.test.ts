// test-tier: 0
// test-seconds: 20
// test-claim: With the model stubbed to pick each family's act in turn, a guest's own words in a
//   shared world become that one named act and nothing more, recorded and replayed with no model;
//   words that fit none are refused with what they could try, at no cost in time.

import { fileURLToPath } from "node:url";
import type { VisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { visitorFamilies } from "../../../packages/application/src/visitor/registered.js";
import { visitorRequest } from "../../../packages/client/src/index.js";
import type { RefereeScript } from "../local/referee-decisions.js";
import { building, inviting, UNSAID } from "./guest-shared-words/commons.js";
import { NOTE, SKETCH, TEAR } from "./guest-shared-words/marking.js";
import { leave, STORE } from "./guest-shared-words/moving.js";
import { help } from "./guest-shared-words/plots.js";
import { ONCE, TALK } from "./guest-shared-words/speech.js";
import { OVER } from "./guest-shared-words/trades.js";
import {
  disclosure,
  guestScope,
  guestWorlds,
  journalOf,
  moveNorth,
  poster,
  type World,
} from "./guest-shared-world.js";
import { type Case, type FamilyWords, PHOTO, picksOf } from "./guest-word-case.js";
import { wickerfold } from "./wickerfold-world.js";

declare global {
  interface ImportMeta {
    /** Vite's, which Vitest runs these files through: a file it finds is one the test imports. */
    glob<T>(
      pattern: string,
      options: { readonly eager: true; readonly import: string },
    ): Readonly<Record<string, T>>;
  }
}

const tallowmere = fileURLToPath(new URL("../../../worlds/tallowmere", import.meta.url));

/** Every family's part, by its file's name. */
const familyWords = Object.fromEntries(
  Object.entries(
    import.meta.glob<FamilyWords>("./guest-shared-words/*.ts", { eager: true, import: "words" }),
  ).flatMap(([file, words]) =>
    words ? [[file.slice("./guest-shared-words/".length, -".ts".length), words]] : [],
  ),
);

const said = Object.entries(familyWords)
  .flatMap(([id, words]) => ("says" in words ? [{ id, ...words }] : []))
  .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));

/** One world's cases, by family, in the order its guest says them. */
const casesOf = (world: "lighthouse" | "town" | "farm") =>
  Object.fromEntries(said.filter((one) => one.world === world).map(({ id, says }) => [id, says]));

/** What the stub picks for every family's words. */
const familyScript: RefereeScript = Object.assign(
  {},
  ...said.map(({ id, says, script }) => ({ ...picksOf({ [id]: says }), ...script })),
);

/** The lighthouse with what every family's case needs in it. */
const lighthouseFor = {
  stacks: Object.assign({}, ...said.map(({ stacks }) => stacks)) as Record<
    string,
    readonly [string, number]
  >,
  policy: (policy: VisitorPolicy): Record<string, unknown> => ({
    ...Object.assign({}, ...said.map((one) => one.policy)),
    entities: policy.entities.map((item) =>
      Object.assign({}, item, ...said.map(({ things }) => things?.[item.id])),
    ),
  }),
};

const NONE = "I turn the lighthouse into a swan.";
const refereeScript: RefereeScript = { ...familyScript, [NONE]: { kind: "none" } };

/** Says each case's words in turn: each becomes its own family's one act, and nothing else. */
async function sayEach(world: World, token: string, cases: Readonly<Record<string, Case>>) {
  const { events, read } = journalOf(world);
  for (const [family, { words, picks, became, records, apart }] of Object.entries(cases)) {
    const before = (await events()).length;
    const { structured } = await world.call("shared_attempt", { token, text: words });
    expect(structured, `${family}: ${JSON.stringify(structured)}`).toMatchObject({
      outcome: { status: "committed", ruling: { changed: true, disclosure } },
    });
    const recorded = (await events()).slice(before);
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
  // A family words never reach says so in its file; one with no file fails here.
  expect(Object.keys(familyWords).sort()).toEqual(visitorFamilies.map(({ id }) => id).sort());
  const [lighthouse, town, farm] = [casesOf("lighthouse"), casesOf("town"), casesOf("farm")];
  const start = await guestWorlds(onTestFinished);
  const market = start("market", true, tallowmere, { refereeScript });
  const green = start("green", true, wickerfold, { refereeScript });
  const world = await start("hall", true, undefined, {
    refereeScript,
    ...lighthouseFor,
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
  const { words } = lighthouse.moving!;
  const went = (await call("shared_attempt", { token: mine.token, text: words })).value;
  expect(went).toMatchObject({
    outcome: { status: "committed", ruling: { act: moveNorth, disclosure } },
    look: { place: { id: "beacon.gallery" } },
  });

  const guild = await market;
  const maker = (await guild.call("shared_join")).value.token;
  await sayEach(guild, maker, town);
  for (const exit of ["yard", "east plot"]) await guild.call("shared_go", { token: maker, exit });
  const { claim, ...composed } = building;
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
