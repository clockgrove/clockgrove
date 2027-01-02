// test-tier: 1
// test-seconds: 30
// test-claim: A player's notebook keeps what they perceived and what they were told, each told thing with
//  its teller and the source the teller gave, a friend's by that friend; it reads as data and in words, by
//  person, place or thing, through the guest tool and the SDK; it has nothing said before they came, while
//  they were gone or in another's ear, and names no whisperer a character kept back,
//  nor what a source is for to one who did not hear that said, however often it is asked; it reads the same
//  after a restart, and what is out of play is not in it.
// test-reason: It needs a served world with characters who answer from memory, two players, a restart of
//  the world on its database and that database's own row rules; no lower tier has them together.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  type VisitorAction,
  visitorRequest,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { decodeResource, encodeResource } from "../../../packages/world-pack-sdk/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, poster, visitor } from "./guest-shared-world.js";
import { growerContext, growersModel, serving, wickerfold } from "./wickerfold-world.js";

const NEWS = "The well has run sweet since the thaw.";
const BABBLE = "Speak in tongues.";
const LONG = "Tell me all of the well.";
const WELL = "Good day! What do you know of the well?";

/** Wickerfold, where players also have a notebook. */
async function village(directory: string): Promise<string> {
  const pack = path.join(directory, "pack");
  await cp(wickerfold, pack, { recursive: true });
  const name = "policies/visitors.json";
  const file = path.join(pack, "resources", name);
  const policy = decodeResource(await readFile(file), name) as object;
  const bytes = encodeResource({ ...policy, notebook: true });
  await writeFile(file, bytes);
  const listed = path.join(pack, "manifest.json");
  const manifest = JSON.parse(await readFile(listed, "utf8"));
  const entry = manifest.policies.find((one: { path: string }) => one.path === name);
  entry.sha256 = await sha256Hex(bytes);
  await writeFile(listed, JSON.stringify(manifest));
  return pack;
}

it("keeps what a player perceived and was told, and by whom", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "notebook-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const model = await growersModel(
    (asked, prompt) => {
      if (asked.includes(BABBLE)) return { reply: [{ text: "la ".repeat(300) }], command: null };
      const { untrusted } = growerContext(prompt);
      const source = untrusted.find(({ key, text }) => key && text.includes(NEWS))?.key;
      // Of a long reply the news is said in one line and its source in the next.
      const day = {
        text: asked.includes(LONG) ? `${"Good day to you. ".repeat(14)}So.` : "Good day.",
      };
      return {
        reply: [
          ...Array(asked.includes(LONG) ? 2 : 1).fill(day),
          ...(source ? [{ text: NEWS, source }] : []),
        ],
        command: null,
      };
    },
    onTestFinished,
    ({ record }) =>
      record === undefined ? "no_claim" : record.includes(NEWS) ? "supported" : "unsupported",
  );
  const pack = await village(directory);
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const sql = async (text: string): Promise<string> =>
      (await database.psqlQuery(fixture.tools, fixture.environment, text)).trim();
    const serve = serving(fixture, workerScript, pack, path.join(directory, "games"), model.origin);
    const place = { kind: "place", id: "wick.village", name: "Wickerfold" };
    const bettany = { id: "wick.bettany", name: "Bettany Crake" };
    const corwin = { id: "wick.corwin", name: "Corwin Ashby" };
    const well = { kind: "thing", id: "wick.well", name: "village well" };
    const person = ({ id, name }: { id: string; name: string }) => ({ kind: "person", id, name });
    const noted = { eventId: expect.any(String), at: "100000" };
    const seen = (text: string, ...about: object[]) => ({
      kind: "perceived",
      ...noted,
      text,
      about: [...about, place],
    });
    const told = (by: { id: string; name: string; kind: string }, said: string, how = "") => ({
      kind: "told",
      ...noted,
      by,
      said,
      text: `Told by ${by.name}${how}: “${said}”`,
      about: [person(by), place],
    });
    const arrival = {
      kind: "perceived",
      ...noted,
      text: expect.stringMatching(
        /^You come into Wickerfold\. A small village .* You see: Bettany/u,
      ),
      about: expect.arrayContaining([place, person(bettany), well]),
    };
    const claimed = { claim: NEWS, way: "told" };
    const fromBettany = {
      ...told({ ...bettany, kind: "inhabitant" }, `Good day. ${NEWS} A visitor told me.`),
      // She said no more of who told her, so neither does the notebook.
      sources: [{ ...claimed, words: "A visitor told me" }],
    };
    const fromCorwin = {
      ...told({ ...corwin, kind: "inhabitant" }, `Good day. ${NEWS} Bettany Crake told me.`),
      sources: [{ ...claimed, words: "Bettany Crake told me", from: person(bettany) }],
      about: [person(corwin), person(bettany), place],
    };

    const kept = await serve("provision", async (world, call) => {
      const cite = world.expectedCitation;
      const act = async (tool: string, args: Record<string, unknown>) => {
        const { value } = await call(tool, args);
        expect(value.outcome).toMatchObject({ status: "committed" });
      };
      const join = async () => (await call("play_join")).value;
      const friend = await join();
      await act("say", { token: friend.token, text: "The bridge is out." });
      const asker = await join();
      const { token } = asker;

      // The friend whispers to Bettany, whose memory of it is recorded after the command.
      const post = poster(world.origin);
      const scope = await guestScope(world.origin, token);
      const here = { version: 1, ...scope };
      const context = await post(
        "/v1/runtime/visitors/state",
        { ...here, remember: false },
        friend.token,
      );
      const recipient = { kind: "character", characterId: bettany.id };
      const whisper: object = { kind: "whisper", text: NEWS, recipient };
      const { body } = visitorRequest(
        scope as never,
        ((await context.json()) as { command: unknown }).command,
        whisper as VisitorAction,
      );
      // The world may be busy with its own work and say so; the same command again is the same act.
      await expect
        .poll(async () => (await post("/v1/runtime/commands", body, friend.token)).status, {
          timeout: 30_000,
        })
        .toBe(200);
      const remembers = (actor: string, words: string) =>
        expect
          .poll(
            () =>
              sql(`SELECT count(*) FROM clockgrove.cognitive_events c JOIN clockgrove.events e
                ON e.event_id=c.payload->>'sourceEventId' WHERE c.event_type='EpisodeRecorded'
                AND c.actor_id='${actor}' AND e.payload->>'text'='${words}'`),
            { timeout: 30_000, interval: 200 },
          )
          .toBe("1");
      await remembers(bettany.id, NEWS);

      await act("say", { token: friend.token, text: "The miller has two keys." });
      const letter = "A letter is under the larder.";
      await act("whisper", {
        token: friend.token,
        personId: asker.personaId,
        text: letter,
      });
      await act("emote", { token: friend.token, text: "points at the well" });
      await act("examine", { token, target: well.id });
      await act("talk", { token, personId: bettany.id, text: WELL });
      await remembers(corwin.id, fromBettany.said);
      await act("talk", { token, personId: corwin.id, text: WELL });
      expect((await call("play_leave", { token })).error).toBe(false);
      await act("say", { token: friend.token, text: "They have gone." });
      expect((await call("play_join", { token })).error).toBe(false);

      const read = async (query: object = {}, by = token) =>
        pageOf((await call("play_notebook", { token: by, ...query })).value);
      const mine = visitor(friend.personaId);
      const theirs = visitor(asker.personaId);
      const glimpse = seen(
        `${mine.name} whispers to Bettany Crake.`,
        person(mine),
        person(bettany),
      );
      const keys = told(mine, "The miller has two keys.");
      const secret = { ...told(mine, letter, " in a whisper"), private: true };
      const pointing = seen(`${mine.name} gestures: points at the well`, person(mine));
      const look = seen(
        "You look closely at the village well. A round stone well with a slate lid and a rope. You notice nothing more about it.",
        well,
      );
      const all = [
        arrival,
        glimpse,
        keys,
        secret,
        pointing,
        look,
        fromBettany,
        fromCorwin,
        arrival,
      ];
      expect(await read()).toEqual({ entries: all });
      // The friend stood by: the same words are in their notebook, and none they said themselves.
      const asked = told(theirs, WELL);
      expect((await read({}, friend.token)).entries).toEqual([
        arrival,
        seen(`${theirs.name} joined Wickerfold.`, person(theirs)),
        seen(`${theirs.name} looks closely at the village well.`, person(theirs), well),
        asked,
        fromBettany,
        asked,
        fromCorwin,
        seen(expect.stringContaining(theirs.name) as never, person(theirs)),
        seen(expect.stringContaining(theirs.name) as never, person(theirs)),
      ]);

      // By a person, a place and a thing, by id or by name, and by what the words themselves name.
      expect(await read({ about: mine.id })).toEqual({
        entries: [glimpse, keys, secret, pointing],
      });
      const village = await read({ about: "wickerfold" });
      expect(village).toEqual({ entries: all });
      expect(await read({ about: well.id })).toEqual({ entries: [arrival, look, arrival] });
      const larder = { entries: [arrival, secret, arrival] };
      expect(await read({ about: "larder" })).toEqual(larder);
      expect(await read({ about: "The bridge" })).toEqual({ entries: [] });
      const sequence = (words: string) =>
        sql(`SELECT partition_sequence FROM clockgrove.events WHERE payload->>'text'='${words}'`);
      const before = await sequence(letter);
      expect(await read({ before })).toEqual({ entries: [arrival, glimpse, keys] });
      const page = await new WorldClient(world.origin).readNotebook(
        async () => token,
        scope as never,
        { about: "larder" },
        new AbortController().signal,
      );
      expect(page).toEqual({ version: 1, ...larder });

      // A source is in the last line that says some of it, and the journal keeps which said the rest.
      await act("talk", { token, personId: corwin.id, text: LONG });
      const [greeting, source] = (await read({ about: corwin.id })).entries.slice(-2);
      expect([greeting.sources, source.sources]).toEqual([undefined, fromCorwin.sources]);
      const pairs: [string, string][] = JSON.parse(
        await sql(`SELECT json_agg(json_build_array(event_id, payload#>>'{sources,0,saidIn,0}'))
          FROM clockgrove.events WHERE jsonb_array_length(payload#>'{sources,0,saidIn}')=1`),
      );
      expect(pairs.map(([id, said]) => [cite(id), cite(said)])).toContainEqual([
        source.eventId,
        greeting.eventId,
      ]);

      // Her model's words are no answer, so she says her author's line, and how she knows it only when asked.
      const ask = async (text: string) =>
        (await call("talk", { token: token, personId: bettany.id, text })).value.outcome.reply.text;
      const line = await ask(BABBLE);
      // One who came between the two never heard what she is the source of.
      const late = (await join()).token;
      const words = "I've always known it";
      expect(await ask("How do you know?")).toBe(`${words}.`);
      const latest = async (by?: string) => (await read({ about: bettany.id }, by)).entries.at(-1);
      const answer = told({ ...bettany, kind: "inhabitant" }, `${words}.`);
      expect(await latest(late)).toEqual(answer);
      const sourced = { ...answer, sources: [{ claim: line, words, way: "told" }] };
      expect(await latest()).toEqual(sourced);
      // Asked again, she names the same line each time.
      for (const _ of ["second", "third"]) {
        expect(await ask("How do you know?")).toBe(`${words}.`);
        expect(await latest()).toEqual(sourced);
      }
      expect(await latest(late)).toEqual(answer);
      return { token, page: await read(), first: before };
    });

    await serve("resume", async (_world, call) => {
      const read = async () => pageOf((await call("play_notebook", { token: kept.token })).value);
      expect(await read()).toEqual(kept.page);
      // Taking acts back is #2172's; to every reader it takes their stretch out of the journal in play.
      // This hides that stretch from the runtime: a whisper, a gesture and the player's own close look.
      const last = BigInt(kept.first) + 2n;
      await sql(`CREATE POLICY taken_back ON clockgrove.journal_events AS RESTRICTIVE FOR SELECT
        USING (partition_sequence NOT BETWEEN ${kept.first} AND ${last})`);
      expect(await read()).toEqual({ entries: kept.page.entries.toSpliced(3, 3) });
    });
  });
});

// Compare the perceived entries apart from the player's act history and current choices.
function pageOf({ time, may, acts, earlierAct, ...page }: Record<string, any>) {
  return page;
}
