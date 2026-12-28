// test-tier: 1
// test-seconds: 90
// test-claim: In one town a game is won, one lost, one given up and one agreed to end, two at once
//  apart; a grower remembers an ending, a score carries over, only a private world stops, and a
//  client's claim of a test of skill comes to the same in a town and in a private world.
// test-reason: An ending is one fact from the guest's act through the database to a character's memory.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { readGameTable, withClientTransaction } from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import {
  bundleLocalWorker,
  type LocalDatabaseFixture,
  type LocalWorldReady,
} from "../local/world.js";
import { localWorldSource } from "../local/world-pack.js";
import { guestScope, poster } from "./guest-shared-world.js";
import {
  type Call,
  controlClock,
  growersModel,
  HAWTHORN,
  HOUR,
  STILE,
  serving,
  settled,
  wickerfold,
} from "./wickerfold-world.js";
import { truthOf, withClient } from "./world-fixture.js";

const GREEN = "wick.village";
const at = (space: string) => ({ is: "player-in", space });
/** Named to sort after the village: a pack's first space is the one its residents are asked in. */
const HILL = "wick.yonder-hill";
/** Hawthorn's can is full, at ten, until someone waters with it. */
const WATERED = { is: "amount", thing: "wick.can-green-2", atMost: 9 };
const HILLTOP = "The race is run: someone stands on the hill.";
const ending = (id: string, when: object, result: string, more: object = {}) => ({
  id,
  name: id,
  how: `${id} comes about.`,
  says: `It ended: ${id}.`,
  when,
  result,
  ...more,
});
const GAMES = [
  {
    id: "race",
    name: "Hill race",
    about: "First up the hill.",
    players: { min: 2, max: 2 },
    start: { on: "players" },
    atOnce: 2,
    space: GREEN,
    score: {
      name: "Season",
      points: [{ id: "up", worth: 2, when: at(HILL) }],
      carry: { games: 2 },
    },
    endings: [ending("hilltop", at(HILL), "win", { others: "loss", says: HILLTOP, points: 3 })],
  },
  {
    id: "drought",
    name: "Drought",
    about: "Keep the Stile bed alive.",
    players: { min: 1, max: 1 },
    start: { on: "event", type: "visitor.commons", thing: "wick.well" },
    endings: [ending("too-late", { is: "elapsed", ms: HOUR }, "loss")],
  },
  {
    id: "wardens",
    name: "Wardens' round",
    about: "For whoever keeps this world.",
    players: { min: 1, max: 1, guests: false, roles: ["operator"] },
    start: { on: "players" },
    endings: [ending("done", at(HILL), "win")],
  },
  {
    id: "members",
    name: "Members",
    about: "For signed-in members.",
    players: { min: 1, max: 1, guests: false, roles: ["world-member"] },
    start: { on: "players" },
    endings: [ending("done", at(HILL), "win")],
  },
  {
    id: "week",
    name: "The week",
    about: "The whole world is this game.",
    players: { min: 1, max: 16 },
    start: { on: "world" },
    endings: [ending("watered", WATERED, "win", { world: "stops" })],
  },
  {
    id: "dawn",
    name: "Dawn",
    about: "For whoever is there when the clock starts.",
    players: { min: 1, max: 1 },
    start: { on: "event", type: "ClockPolicyChanged" },
    endings: [ending("noon", { is: "elapsed", ms: 1000 * HOUR }, "neither")],
  },
  {
    id: "climb",
    name: "Climb",
    about: "Up the steep side.",
    players: { min: 1, max: 2, roles: ["world-guest"] },
    start: { on: "players" },
    score: {
      name: "Style",
      points: [{ id: "clean", worth: 2, when: { is: "tried", test: "climb", result: "good" } }],
    },
    tests: [
      {
        id: "climb",
        act: { kind: "moved", spaceId: HILL },
        does: "Climb the hill.",
        good: { happens: true, words: "Up in one go." },
        fair: { happens: true, words: "Up at last." },
        poor: { happens: false, words: "You slip back." },
      },
    ],
    endings: [ending("up", at(HILL), "win")],
  },
];

/** Wickerfold with a hill and `GAMES`, written under `directory`. */
async function gamesPack(directory: string) {
  const pack = path.join(directory, "pack");
  await cp(wickerfold, pack, { recursive: true });
  const read = async (name: string) =>
    decodeResource(await readFile(path.join(pack, name)), name) as any;
  const write = async (name: string, value: unknown) => {
    const bytes = encodeResource(value);
    await writeFile(path.join(pack, name), bytes);
    return sha256Hex(bytes);
  };
  const manifest = await read("manifest.json");
  const policy = await read("resources/policies/visitors.json");
  const village = await read("resources/spaces/village.json");
  policy.games = GAMES;
  for (const [name, id] of [["hill", HILL]] as const) {
    const file = `spaces/${name}.json`;
    policy.spaces[0].exits.push({ name, to: id });
    policy.spaces.push({
      id,
      name: `The ${name}`,
      description: `The ${name}, a short walk from the green.`,
      exits: [{ name: "back", to: GREEN }],
    });
    const sha256 = await write(`resources/${file}`, {
      ...village,
      id,
      frame: { ...village.frame, frameId: id },
      regions: [{ ...village.regions[0], frameId: id, regionId: id }],
    });
    manifest.spaces.push({ id, path: file, sha256, version: 1 });
  }
  manifest.spaces.sort((a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1));
  manifest.policies.find(({ id }: { id: string }) => id === "wick.visitors").sha256 = await write(
    "resources/policies/visitors.json",
    policy,
  );
  await write("manifest.json", manifest);
  // Seeding reads the pack whole, and gives the manifest the hash its new places come to.
  await write("manifest.json", (await localWorldSource(pack, "games")).manifest);
  return pack;
}

const same = { status: "replayed", matchesLive: true };
/** A model that words the race's ending from the memory that holds it. */
function answer(_asked: string, prompt: string) {
  const [, { content }] = JSON.parse(prompt) as [unknown, { content: { text: string }[] }];
  const { untrusted } = JSON.parse(content[0]!.text.split("\n", 1)[0]!) as {
    untrusted: { key?: string; text: string }[];
  };
  const source = untrusted.find(({ key, text }) => key && text.includes(HILLTOP))?.key;
  return source === undefined
    ? { reply: [{ text: "What race?" }], command: null }
    : { reply: [{ text: HILLTOP, source }], command: null };
}
type Guest = { readonly token: string; readonly personaId: string };

/** Serves the town of `gamesPack` for `play`, with what its guests do there. */
async function town(
  finished: (stop: () => void | Promise<void>) => void,
  play: (guests: Guests) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "games-"));
  finished(() => rm(directory, { recursive: true, force: true }));
  const model = await growersModel(answer, finished);
  const workerScript = bundleLocalWorker(directory);
  const pack = await gamesPack(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "g"), model.origin);
    await serve("provision", (world, call) => play(guestsOf(world, call, fixture)));
  });
}

type Guests = ReturnType<typeof guestsOf>;
function guestsOf(world: LocalWorldReady, call: Call, fixture: LocalDatabaseFixture) {
  const sql = truthOf(fixture);
  const join = async () => (await call("shared_join")).value;
  const act = async (who: Guest, kind: string, args: object = {}) => {
    const { outcome } = (await call("shared_commons", { token: who.token, kind, ...args })).value;
    const answer = await settled(call, who.token, outcome);
    if (kind === "game-give-up")
      expect(answer.endings).toMatchObject([
        { gameId: "game-3", ending: "gave-up", result: "loss" },
      ]);
    const { code, status } = answer;
    return code ?? status;
  };
  const games = async (who: Guest) => (await call("shared_games", { token: who.token })).value;
  const go = async (who: Guest, exit: string) =>
    (await call("shared_go", { token: who.token, exit })).value.outcome;
  /** Climbs the hill, poorly and then well, by the client's own word: each answer, and what is kept. */
  const climbed = async (who: Guest) => {
    expect(await act(who, "game-start", { game: "members" })).toBe("not-allowed");
    expect(await act(who, "game-start", { game: "climb" })).toBe("committed");
    const { id: gameId, tests } = (await games(who)).playing.at(-1);
    const ask = { token: who.token, gameId, result: "preview", act: "go", exit: "hill" };
    const preview = (await call("shared_try", ask)).value;
    expect(preview.look.place.id).toBe(GREEN);
    expect(preview.outcome).toEqual({
      status: "preview",
      stakes: {
        test: "climb",
        does: "Climb the hill.",
        results: {
          good: { happens: true, words: "Up in one go.", score: 2, ending: "win" },
          fair: { happens: true, words: "Up at last.", score: 0, ending: "win" },
          poor: { happens: false, words: "You slip back.", score: 0, ending: null },
        },
      },
    });
    const answers = [];
    for (const result of ["poor", "good"]) {
      const args = { token: who.token, gameId, result, act: "go", exit: "hill" };
      const { outcome, look } = (await call("shared_try", args)).value;
      answers.push([outcome, look.place.id]);
    }
    await go(who, "back");
    const { worldId } = await guestScope(world.origin, who.token);
    expect(
      await sql(`SELECT DISTINCT roles FROM clockgrove.world_memberships
      WHERE world_id='${worldId}' AND persona_id='${who.personaId}'`),
    ).toBe("{world-member,world-guest}");
    const kept =
      await sql(`SELECT json_agg(json_build_array(command_id, payload->'fact') ORDER BY partition_sequence)
          FROM clockgrove.events WHERE world_id='${worldId}' AND payload#>>'{fact,gameId}'='${gameId}'
          AND payload#>>'{fact,personaId}'='${who.personaId}'`);
    // The same cognition deadline as the spoken ending below. The preview leaves no episode.
    const remembered = () =>
      sql(`SELECT count(*) FROM clockgrove.cognitive_events c JOIN clockgrove.events e
      ON e.world_id=c.world_id AND e.timeline_id=c.timeline_id AND e.event_id=c.payload->>'sourceEventId'
      WHERE c.world_id='${worldId}' AND c.actor_id='wick.bettany' AND c.event_type='EpisodeRecorded'
      AND c.payload#>>'{salience,policyVersion}'='clockgrove-failed-try-salience@1'
      AND e.payload#>>'{fact,gameId}'='${gameId}' AND e.payload#>>'{fact,happens}'='false'`);
    await expect.poll(remembered, { timeout: 30_000, interval: 200 }).toBe("1");
    const records = JSON.parse(kept);
    const facts = records.map(
      ([, { principalId: _p, worldMembershipId: _m, personaId: _i, ...fact }]: [
        string,
        Record<string, unknown>,
      ]) => fact,
    );
    // Each world issued its own move. Check both references before comparing by role.
    const move = records[1][0];
    expect(move).toEqual(expect.any(String));
    expect(move).not.toBe(records[0][0]);
    const change = answers[1]![0].scoreChanges[0];
    expect([change.commandId, facts[2].credit.commandId]).toEqual([move, move]);
    change.commandId = "successful climb";
    facts[2].credit.commandId = "successful climb";
    return { tests, answers, facts };
  };
  const say = async (who: Guest) =>
    (await call("shared_say", { token: who.token, text: "Well played." })).value.outcome;
  const perceived = async (who: Guest): Promise<string[]> =>
    (await call("shared_wait", { token: who.token })).value.perceived;
  const post = poster(world.origin);
  /** Waters Hawthorn, which wins the week, and reads what became of the world. */
  const played = async (who: Guest) => {
    const bed = { plotId: HAWTHORN };
    expect(await act(who, "plot-claim", bed)).toBe("committed");
    expect(await act(who, "plot-water", { ...bed, quantity: 1 })).toBe("committed");
    const { ended, over } = await games(who);
    const at = await guestScope(world.origin, who.token);
    const running = await sql(`SELECT clock_policy FROM clockgrove.partition_states
          WHERE world_id='${at.worldId}'`);
    const journal = async (body: object) =>
      (
        await post(
          "/v1/runtime/journal",
          { schemaVersion: 1, ...at, ...body },
          world.owner.credential,
        )
      ).json() as Promise<Record<string, unknown>>;
    const { journalHead } = await journal({});
    const { replay } = await journal({ replayTo: journalHead });
    return [ended.at(-1).ending, over, running, await say(who), replay];
  };
  return {
    world,
    environment: fixture.environment,
    sql,
    post,
    call,
    join,
    act,
    games,
    go,
    say,
    climbed,
    perceived,
    played,
  };
}

it.concurrent(
  "plays a town's games to their endings, each apart, and the town goes on",
  {
    timeout: 300_000,
  },
  // Its own `expect`: the shared one cannot poll once the other test has ended.
  ({ expect, onTestFinished }) =>
    town(onTestFinished, async (guests) => {
      const { world, environment, sql, post, call, join, act, games, go, perceived, played } =
        guests;
      const [a, b, c, d] = [await join(), await join(), await join(), await join()];
      const race = async (one: Guest, other: Guest, gameId: string) => [
        await act(one, "game-start", { game: "race" }),
        await act(other, "game-join", { gameId }),
        await act(one, "game-invite", { gameId, personaId: other.personaId }),
        (await games(other)).invitations.map(({ id }: { id: string }) => id),
        await act(other, "game-join", { gameId }),
      ];
      const raced = ["committed", "not-invited", "committed"];

      expect(await act(a, "game-start", { game: "wardens" })).toBe("not-allowed");
      // The week began with the world, and two races run beside it.
      expect(await race(a, b, "game-2")).toEqual([...raced, ["game-2"], "committed"]);
      expect(await race(c, d, "game-3")).toEqual([...raced, ["game-3"], "committed"]);
      const apart = await games(c);
      expect(apart).toMatchObject({
        playing: [
          { id: "game-1", game: { id: "week" }, status: "playing" },
          {
            id: "game-3",
            game: { id: "race" },
            status: "playing",
            players: [
              { id: c.personaId, status: "playing", agrees: false, score: 0 },
              { id: d.personaId, status: "playing", agrees: false, score: 0 },
            ],
            turn: null,
            score: { name: "Season", until: { games: 2 } },
            endsWhen: [
              { by: "goal", when: at(HILL), who: "any", result: "win", others: "loss" },
              { by: "giving-up", result: "loss", others: "neither" },
              { by: "agreeing", result: "neither", others: "neither" },
            ],
          },
        ],
        ended: [],
      });

      // Won: whoever stands on the green perceives it, a grower too, and the other race is untouched.
      const win = (await call("shared_go", { token: b.token, exit: "hill" })).value;
      expect(win.outcome).toMatchObject({ status: "committed" });
      expect(win.outcome.endings).toEqual([
        {
          gameId: "game-2",
          game: "race",
          ending: "hilltop",
          says: HILLTOP,
          result: "win",
          score: 5,
        },
      ]);
      expect(win.items).toContainEqual(
        expect.objectContaining({
          category: "game",
          private: true,
          text: `game-2 ended. ${HILLTOP} You won.`,
        }),
      );
      const loss = (await call("shared_wait", { token: a.token })).value;
      expect(loss.items).toContainEqual(
        expect.objectContaining({
          category: "game",
          private: true,
          text: `game-2 ended. ${HILLTOP} You lost.`,
        }),
      );
      expect(loss.perceived).not.toContain(`game-2 ended. ${HILLTOP} You lost.`);
      expect((await games(a)).ended).toMatchObject([
        {
          id: "game-2",
          ending: "hilltop",
          says: HILLTOP,
          players: [
            { id: a.personaId, result: "loss", score: 0 },
            { id: b.personaId, result: "win", score: 5 },
          ],
          table: { games: 1, complete: false },
        },
      ]);
      // The season's table is found in the journal by its key, should the state ever let it go.
      const [event] = JSON.parse(
        await sql(`SELECT json_agg(e) FROM clockgrove.events e
          WHERE payload#>>'{fact,table,games}'='1'`),
      );
      const { table } = event.payload.fact;
      const { tenant_id: tenantId, timeline_id: timelineId, partition_id: partitionId } = event;
      const place = { tenantId, timelineId, partitionId } as Parameters<typeof readGameTable>[1];
      const authorization = {
        ...{ tenantId, principalId: table.scores[0].principalId },
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      } as unknown as RuntimeAuthorizationContext;
      const kept = (key: string) =>
        withClient(environment, (client) =>
          withClientTransaction(client, { authorization }, () => readGameTable(client, place, key)),
        );
      expect([await kept(table.key), await kept("nobody's")]).toEqual([table, null]);
      expect(await games(c)).toEqual(apart);
      expect(await perceived(d)).toContain(HILLTOP);
      expect(await perceived(b)).not.toContain(HILLTOP);
      const scope = await guestScope(world.origin, a.token);
      const remembered = () =>
        sql(`SELECT count(*) FROM clockgrove.cognitive_events c JOIN clockgrove.events e
          ON e.event_id=c.payload->>'sourceEventId' WHERE c.event_type='EpisodeRecorded'
          AND c.actor_id='wick.bettany' AND e.payload->'fact'->>'says'='${HILLTOP}'`);
      await expect.poll(remembered, { timeout: 30_000, interval: 200 }).toBe("1");
      const asked = { token: c.token, personId: "wick.bettany", text: "How did the race go?" };
      expect((await call("shared_talk", asked)).value.outcome.reply).toMatchObject({
        text: `${HILLTOP} I heard it and did not see who it was.`,
        sources: [
          {
            claim: HILLTOP,
            words: "I heard it and did not see who it was",
            how: { way: "heard", unknownWho: true },
          },
        ],
      });

      // Given up, and then agreed: the second race of the first two closes their season.
      expect(await act(d, "game-give-up", { gameId: "game-3" })).toBe("committed");
      expect((await games(c)).ended).toMatchObject([
        {
          ending: "gave-up",
          players: [
            { id: c.personaId, result: "neither" },
            { id: d.personaId, result: "loss" },
          ],
        },
      ]);
      await go(b, "back");
      expect(await race(a, b, "game-4")).toEqual([...raced, ["game-4"], "committed"]);
      expect(await act(a, "game-agree", { gameId: "game-4" })).toBe("committed");
      expect((await games(b)).playing[1].players).toMatchObject([
        { agrees: true },
        { agrees: false },
      ]);
      expect(await act(b, "game-agree", { gameId: "game-4" })).toBe("committed");
      expect((await games(b)).ended[1]).toMatchObject({
        ending: "agreed",
        players: [{ result: "neither" }, { result: "neither" }],
        table: { games: 2, scores: [{ score: 0 }, { score: 5 }], complete: true },
      });

      // Lost: drawing from the well began a drought for whoever drew, and time alone ended it.
      const bed = { plotId: STILE };
      const draw = { ...bed, sourceObjectId: "wick.well", quantity: 1 };
      expect([
        await act(a, "plot-claim", bed),
        await act(a, "plot-water", { ...bed, quantity: 1 }),
        await act(a, "plot-fill", draw),
      ]).toEqual(["committed", "committed", "committed"]);
      const advanced = { ...scope, throughMs: 3 * HOUR };
      for (;;) {
        const moved = await post(
          new URL(world.clock.advance).pathname,
          advanced,
          world.owner.credential,
        );
        const result = (await moved.json()) as { complete: boolean };
        if (result.complete === false) continue;
        expect(result).toMatchObject({ complete: true });
        break;
      }
      expect((await games(a)).ended[2]).toMatchObject({
        ending: "too-late",
        players: [{ id: a.personaId, result: "loss" }],
      });

      const said = { status: "committed" };
      expect(await played(c)).toMatchObject(["watered", null, "", said, same]);
    }),
);

it.concurrent(
  "stops a private world, and its clock, with the ending that stops it",
  {
    timeout: 300_000,
  },
  ({ expect, onTestFinished }) =>
    town(onTestFinished, async ({ world, call, join, games, climbed, played }) => {
      const early = await join();
      const inTown = await climbed(early);
      const apart = (await call("start_world", {})).value;
      await call("shared_join", { token: apart.token });
      expect(await climbed(apart)).toEqual(inTown);
      const scope = await guestScope(world.origin, early.token);
      // Its owner starts the town's clock, which a private world then follows.
      const resumed = await controlClock(world, scope, "ResumeWorld");
      expect([resumed.status, await resumed.text()]).toEqual([200, expect.any(String)]);
      // The clock's own event starts a game for whoever is there.
      expect((await games(early)).playing).toMatchObject([
        { game: { id: "week" }, players: [{ you: true }] },
        { game: { id: "dawn" }, players: [{ id: early.personaId, you: true }] },
      ]);
      const mine = (await call("start_world", {})).value;
      await call("shared_join", { token: mine.token });
      const tried = { action: "game-try", gameId: "game-2", test: "climb", source: "client" };
      expect(inTown).toMatchObject({
        tests: [{ id: "climb", does: "Climb the hill." }],
        answers: [
          [{ status: "committed", text: "You slip back.", skill: { happens: false } }, GREEN],
          [{ status: "committed", text: "Up in one go.", skill: { happens: true } }, HILL],
        ],
        facts: [
          { ...tried, result: "poor", happens: false },
          { ...tried, result: "good", happens: true },
          { action: "game-points", points: "clean", worth: 2 },
        ],
      });
      const paused = expect.stringContaining('["running", ["boolean", false]]');
      const stopped = { status: "refused", code: "world-over" };
      expect(await played(mine)).toMatchObject(["watered", "game-1", paused, stopped, same]);
    }),
);
