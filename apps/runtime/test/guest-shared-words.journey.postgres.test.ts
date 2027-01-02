// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: With the model stubbed to pick each family's act in turn, a guest's own words in a
//   shared world become that one named act and nothing more, recorded and replayed with no model;
//   words that fit none are refused with what they could try, at no cost in time.
import { basename } from "node:path";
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
import { act, type Case, type FamilyWords, PHOTO } from "./guest-word-case.js";
import { wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const tallowmere = fileURLToPath(new URL("../../../worlds/tallowmere", import.meta.url));

/** Every family's part, from its own file. */
// @ts-expect-error -- Vite's own, which Vitest runs this through: each file found is one it imports.
const found: Readonly<Record<string, FamilyWords | undefined>> = import.meta.glob(
  "./guest-shared-words/*.ts",
  { eager: true, import: "words" },
);
const families = Object.entries(found).flatMap(([file, words]) =>
  words ? [{ id: basename(file, ".ts"), ...words }] : [],
);
const said = families
  .flatMap((family) => ("says" in family ? [family] : []))
  .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));

/** One world's cases, by family, in the order its guest says them. */
const casesOf = (world: (typeof said)[number]["world"]) =>
  Object.fromEntries(said.filter((one) => one.world === world).map(({ id, says }) => [id, says]));

/** What families ask of one thing or policy, together: lists are joined, and objects field by field. */
function together(parts: readonly (object | undefined)[]): Record<string, unknown> {
  const all: Record<string, unknown> = {};
  for (const [key, value] of parts.flatMap((part) => Object.entries(part ?? {}))) {
    const held = all[key];
    all[key] =
      Array.isArray(held) && Array.isArray(value)
        ? [...held, ...value]
        : held && value && typeof held === "object" && typeof value === "object"
          ? together([held, value])
          : value;
  }
  return all;
}

/** The lighthouse with what every family's case needs in it. */
const pacedPolicy = together(said.filter((one) => one.world === "paced").map((one) => one.policy));
const lighthouseFor = {
  facts: said.flatMap(({ facts = [] }) => facts),
  stacks: Object.assign({}, ...said.map(({ stacks }) => stacks)),
  behavior: together(said.map((one) => one.behavior)),
  policy: (policy: VisitorPolicy) => ({
    ...together(said.filter((one) => one.world !== "paced").map((one) => one.policy)),
    entities: policy.entities.map((item) => ({
      ...item,
      ...together(said.map(({ things }) => things?.[item.id])),
    })),
  }),
};

const BUDGET = "I scribble Marigold on my snap.";
const FAILED = "I scribble Hyacinth on my snap.";
const UNSIGNED = "I scribble Daffodil on my snap.";
const NONE = "I turn the lighthouse into a swan.";
const refereeScript: RefereeScript = Object.assign(
  {
    [NONE]: { kind: "none" },
    [BUDGET]: { refused: "referee-budget" },
    [FAILED]: { refused: "referee-unavailable", afterDispatch: true },
    [UNSIGNED]: act("write", { target: "*" }, { first: "none", a0_last: "none" }),
  },
  ...said.map(({ says, script }) => ({ [says.words]: says.picks, ...script })),
);

/** Says each case's words in turn: each becomes its own family's one act, and nothing else. */
async function sayEach(world: World, token: string, cases: Readonly<Record<string, Case>>) {
  const { events, read } = journalOf(world);
  const now = async () =>
    Number(
      (await read("SELECT simulation_time FROM clockgrove.partition_states"))[0]!.simulation_time,
    );
  for (const [family, one] of Object.entries(cases)) {
    const { words, picks, became, records, passesTime, apart } = one;
    await one.before?.(world, token);
    const before = (await events()).length;
    const from = passesTime === undefined ? 0 : await now();
    const { structured, value } = await world.call("attempt", { token, text: words });
    if (one.confirm) {
      expect(structured).toMatchObject({
        outcome: { status: "refused", code: "confirmation-required", confirm: expect.any(String) },
      });
      expect((await events()).length).toBe(before);
      const accepted = await world.call(one.confirm.tool, {
        token,
        ...one.confirm.fields,
        confirm: value.outcome.confirm,
      });
      expect(accepted.structured).toMatchObject({
        outcome: { status: "committed", text: expect.any(String) },
      });
    } else
      expect(structured, `${family}: ${JSON.stringify(structured)}`).toMatchObject({
        outcome: {
          status: "committed",
          text: expect.any(String),
          ruling: { changed: true, disclosure },
        },
      });
    const since = (await events()).slice(before);
    // Choosing the act took nothing: only the act itself did.
    if (passesTime !== undefined) expect((await now()) - from, family).toBe(passesTime);
    const recorded = passesTime
      ? since.filter(({ command }) => String(command).endsWith(":act"))
      : since;
    expect(recorded, family).toMatchObject(records);
    if (picks.kind !== "act") continue;
    if (!one.confirm)
      expect(structured).toMatchObject({ outcome: { ruling: { act: became ?? picks.act } } });
    // The choice is kept with the attempt, whose own command recorded nothing in the world.
    const command =
      one.confirm && one.confirm.tool !== "attempt"
        ? value.outcome.confirm
        : String(recorded[0]!.command);
    expect(command).toMatch(/:act$/u);
    const [kept] = await read(
      `SELECT d.inputs->'referee' AS referee,d.inputs->>'principalId' AS player
       FROM clockgrove.authority_decisions d JOIN clockgrove.command_receipts r USING (tenant_id,command_id)
       JOIN clockgrove.command_receipts a ON a.tenant_id=r.tenant_id AND a.command_id=r.command_id||':act'
        AND a.xmin=r.xmin WHERE d.command_id=$1`,
      [command.slice(0, -":act".length)],
    );
    expect(kept?.referee).toMatchObject({ chosen: became ?? picks.act });
    expect(kept?.referee).not.toHaveProperty("action");
    expect(
      await read(
        "SELECT words FROM clockgrove.player_attempt_words WHERE command_id=$1",
        [command.slice(0, -":act".length)],
        kept!.player,
      ),
    ).toEqual(apart ? [] : [{ words }]);
    if (apart) {
      expect((await world.call("play_recap", { token })).value.attempts.at(-1)).toEqual({
        words: NOTE,
        writing: "written",
        interpretation: became ?? picks.act,
      });
      const refused = (await world.call("attempt", { token, text: UNSIGNED })).value.outcome;
      expect(refused).toMatchObject({
        code: "no-effect",
        reason: expect.stringContaining("leave something out"),
      });
      expect((await world.call("play_recap", { token })).value.attempts.at(-1)).toEqual({
        words: null,
        writing: "refused",
        reason: refused.reason,
        interpretation: became ?? picks.act,
      });
    }
  }
}

it("turns a guest's own words into one act of every family, or none", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  // A family words never reach says so in its file; one with no file fails here.
  expect(families.map(({ id }) => id).sort()).toEqual(visitorFamilies.map(({ id }) => id).sort());
  const wordless = families.flatMap((family) => ("unreached" in family ? [family.id] : []));
  for (const family of visitorFamilies.filter(({ id }) => wordless.includes(id)))
    expect(family.offers({} as never), family.id).toEqual([]);
  const lighthouse = casesOf("lighthouse");
  const start = await guestWorlds(onTestFinished);
  const market = start("market", true, tallowmere, { refereeScript });
  const green = start("green", true, wickerfold, { refereeScript });
  const slow = start("slow", true, undefined, {
    refereeScript,
    time: "play",
    policy: pacedPolicy,
  });
  const witnesses = start("witnesses", true, undefined, { refereeScript, tellDeeds: true });
  const world = await start("hall", true, undefined, { refereeScript, ...lighthouseFor });
  const { call } = world;
  const { token } = (await call("play_join")).value;
  const { events, head, read, replays } = journalOf(world);
  // The guest passed a photo at the world, whose row only they may write.
  await call("say", { token, text: "Hello." });
  const [guest] = await read(
    "SELECT tenant_id,world_id,principal_id FROM clockgrove.events WHERE event_type='VisitorSpeech'",
  );
  await read(
    `INSERT INTO clockgrove.media_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
       VALUES ($1,$2,$3,$4,'photo','words','A pier in the rain.')`,
    [...Object.values(guest!), PHOTO],
    guest!.principal_id,
  );

  // Words that fit nothing change nothing and take no time; the answer names what is open.
  const still = await head();
  const looked = (await call("scene", { token })).value;
  const none = (await call("attempt", { token, text: NONE })).value;
  expect(none.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: expect.stringMatching(
      /^Nothing you can do here matches that\. You could .+; or .+\.$/u,
    ),
  });
  expect(looked).toMatchObject(none.look);
  // An act keeps its own rules: a way that is closed to a named move is closed to words.
  const closed = (await call("attempt", { token, text: STORE })).value;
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
  expect((await call("play", print)).value.media.words).toBe(
    `Written on it: “${NOTE}”\nA pier in the rain.`,
  );
  // Before a choice, neither a dispatch refusal nor a failed call rules out writing.
  for (const [text, code] of [
    [BUDGET, "referee-budget"],
    [FAILED, "unavailable"],
  ] as const) {
    const attempt = await call("attempt", { token, text });
    expect(attempt.value.outcome).toMatchObject({ status: "refused", code });
    expect((await call("play_recap", { token })).value.attempts.at(-1)).toEqual({
      words: null,
      interpretation: { kind: "undecided" },
    });
  }
  // The first writing may have left the latest page by now.
  const againWritten = await call("attempt", {
    token,
    text: `I scribble ${NOTE} across my snap.`,
  });
  expect(againWritten.value.outcome.status).toBe("committed");
  expect((await call("play_recap", { token })).value.attempts.at(-1)).toEqual({
    words: NOTE,
    writing: "written",
    interpretation: { kind: "write", target: print.target },
  });
  const recorded = `SELECT count(*)::int AS holding FROM clockgrove.command_receipts AS r
    LEFT JOIN clockgrove.events AS e USING (tenant_id,command_id)
    LEFT JOIN clockgrove.authority_decisions AS d USING (tenant_id,command_id)
    WHERE concat(convert_from(r.command_bytes,'UTF8'),r::text,e::text,d::text) LIKE $1`;
  // The words they said aloud are found where a writing's are not.
  expect(await read(recorded, ["%kettle%"], guest!.principal_id)).not.toEqual([{ holding: 0 }]);
  for (const part of [NOTE, "Rosebud", "Daffodil", "Marigold", "Hyacinth"])
    expect(await read(recorded, [`%${part}%`], guest!.principal_id)).toEqual([{ holding: 0 }]);
  const witness = (await call("play_join")).value.token;
  expect((await call("play_recap", { token: witness })).value).not.toHaveProperty("attempts");
  // Words that would tear it up are only warned of: it is torn by naming the thing on the player's yes.
  const warned = (await call("attempt", { token, text: TEAR })).value.outcome;
  expect(warned).toMatchObject({ status: "refused", code: "confirmation-required" });
  expect((await call("play", print)).value.media.words).toContain(NOTE);
  const tear = await call("tear", { ...print, confirm: warned.confirm });
  expect(tear.value.outcome.status).toBe("committed");
  expect((await call("play", print)).value.outcome.code).toBe("unplayable");

  const afterTear = (await call("play_recap", { token })).value.attempts;
  expect(afterTear).toContainEqual({
    words: null,
    writing: "gone",
    interpretation: { kind: "write", target: print.target },
  });
  expect(JSON.stringify(afterTear)).not.toContain(NOTE);
  // With someone else in the world, the part they divided off can be claimed as their own.
  // By now one guest may have made a minute's calls, which no player does.
  await truthOf(world.fixture!)("UPDATE clockgrove.world_mcp_budgets SET calls=0, work_units=0");
  await sayEach(world, token, casesOf("company"));

  // The same attempt sent again answers from its receipts: the model is not asked a second time.
  const scope = await guestScope(world.world.origin, token);
  const post = poster(world.world.origin);
  const context = await post(
    "/v1/runtime/visitors/state",
    { remember: false, version: 1, ...scope },
    token,
  );
  const { body } = visitorRequest(
    scope as never,
    ((await context.json()) as { command: unknown }).command,
    {
      kind: "referee",
      action: ONCE,
    },
  );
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
  const mine = (await call("play_start", {})).value;
  expect(mine.world.worldId).not.toBe(world.world.scope.worldId);
  // Its author's picture is torn up there by whoever holds it, and is no player's to write on.
  const own = { token: mine.token, target: "beacon.axe-01" };
  await call("carry", { token: mine.token, act: "pickup", thingId: own.target });
  const refused = (await call("write", { ...own, text: NOTE })).value.outcome;
  expect(refused).toMatchObject({ code: "not-media", reason: expect.stringContaining("a player") });
  const viewed = (await call("play", own)).value;
  expect(viewed.media.words).toBe(SKETCH);
  const open = async () => {
    const event = { version: 1, ...scope, ...mine.world, event: viewed.outcome.eventId };
    return (await post("/v1/runtime/media/open", event, mine.token)).status;
  };
  expect(await open()).toBe(200);
  const loss = (await call("tear", own)).value.outcome;
  expect(loss.reason).toContain("nobody in this world can view or play it again");
  const torn = (await call("tear", { ...own, confirm: loss.confirm })).value.outcome;
  expect(torn.status).toBe("committed");
  expect(await open()).toBe(404);
  expect((await call("play", own)).value.outcome.code).toBe("unplayable");
  const { words } = lighthouse.moving!;
  const went = (await call("attempt", { token: mine.token, text: words })).value;
  expect(went).toMatchObject({
    outcome: { status: "committed", ruling: { act: moveNorth, disclosure } },
    look: { place: { id: "beacon.gallery" } },
  });

  const guild = await market;
  const maker = (await guild.call("play_join")).value.token;
  await sayEach(guild, maker, casesOf("town"));
  for (const exit of ["yard", "east plot"]) await guild.call("go", { token: maker, exit });
  const { claim, ...composed } = building;
  await sayEach(guild, maker, { claim });
  // Words that fit an act but leave out what it takes do nothing, and the answer says what to add.
  const before = await journalOf(guild).head();
  const unsaid = (await guild.call("attempt", { token: maker, text: UNSAID })).value;
  expect(unsaid.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: expect.stringMatching(/leave something out\. .*the name of the new room; and what/u),
  });
  expect(await journalOf(guild).head()).toEqual(before);
  // A way already called what a stand-in might be leaves building open.
  const named = await guild.call("action", {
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
  const friend = (await guild.call("play_join")).value;
  const { invite, revoke } = inviting(friend.personaId);
  for (const exit of ["yard", "east plot"]) await guild.call("go", { token: friend.token, exit });
  await sayEach(guild, maker, { invite });
  await guild.call("play_leave", { token: friend.token });
  await sayEach(guild, maker, { revoke, leave });
  await journalOf(guild).replays();

  const watched = await witnesses;
  await sayEach(watched, (await watched.call("play_join")).value.token, casesOf("witnesses"));

  const unhurried = await slow;
  const pacer = (await unhurried.call("play_join")).value.token;
  // Where time moves with play, a join's own rules run after its answer.
  await expect.poll(journalOf(unhurried).ruled).toBe(true);
  await sayEach(unhurried, pacer, casesOf("paced"));

  const lane = await green;
  const farmer = (await lane.call("play_join")).value;
  await sayEach(lane, farmer.token, casesOf("farm"));
  const kept = await journalOf(lane).head();
  const over = (await lane.call("attempt", { token: farmer.token, text: OVER })).value;
  expect(over.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: expect.stringMatching(/ask for too much\. .*how much water they offer.*, 10 at most/u),
  });
  expect(await journalOf(lane).head()).toEqual(kept);
  await lane.call("play_join");
  await sayEach(lane, farmer.token, help);
  const talked = (await lane.call("attempt", { token: farmer.token, text: TALK })).value;
  expect(talked.outcome).toMatchObject({
    status: "committed",
    text: `You said to Bettany Crake: ${TALK}`,
    ruling: { act: { kind: "talk", to: "wick.bettany" } },
    reply: { speaker: { id: "wick.bettany" }, text: expect.any(String) },
  });
  // The first line of a resident talk saves the choice before the resident replies.
  expect(
    await journalOf(lane).read(`SELECT line.command_id FROM clockgrove.command_receipts line
    JOIN clockgrove.command_receipts ask ON line.tenant_id=ask.tenant_id AND line.xmin=ask.xmin
    WHERE line.command_id LIKE '%:said' AND ask.referee_answer IS NOT NULL
      AND ask.result#>>'{value,chosen,act,kind}'='talk'`),
  ).toHaveLength(1);
  await journalOf(lane).replays();
});
