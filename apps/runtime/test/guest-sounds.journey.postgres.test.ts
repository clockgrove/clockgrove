// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 45
// test-claim: With the model stubbed to pick each, a guest's own words become one sound: heard in
//   the rooms its loudness reaches and no further, its maker told only to who sees them, doing nothing
//   else, recorded with its length and replayed with no model; a resident it is made at answers.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { type VisitorAction, visitorRequest } from "../../../packages/client/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, guestWorlds, journalOf, poster, visitor } from "./guest-shared-world.js";
import { growersModel, serving, wickerfold } from "./wickerfold-world.js";

/** The stub's pick: the kind of sound, then what it is at, by its place in the second question. */
const pick = (kind: string, first = "none") => ({
  kind: "act" as const,
  act: { kind },
  answers: { first },
});
const SHANTY = "sing a sea shanty to the lens";
const KNOCK = "knock on the gallery door";
const HELP = "call out for help";
const OPEN = "sing the oil store open";
const HUM = "hum under my breath";
const CLAP = "clap for my friend";
const KEEPER = "sing for the keeper";

it("makes a guest's sound heard as far as it carries, and nothing more", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const running = await start("hall", true, undefined, {
    policy: ({ spaces, entities }) => ({
      entities: entities.map((item) =>
        item.id === "beacon.glass" ? { ...item, article: "the" } : item,
      ),
      spaces: spaces.map((room) => (room.id === "beacon.tower" ? { ...room, dark: true } : room)),
    }),
    refereeScript: {
      [SHANTY]: pick("sing", "8"),
      [KNOCK]: pick("knock", "11"),
      [HELP]: pick("call"),
      [OPEN]: pick("sing", "12"),
      [HUM]: pick("hum"),
      [CLAP]: pick("clap", "2"),
      [KEEPER]: pick("sing", "1"),
    },
  });
  const { call, world } = running;
  const join = async () => (await call("play_join")).value;
  const [maker, near, next, far] = [await join(), await join(), await join(), await join()];
  const go = (token: string, exit: string) => call("go", { token, exit });
  await go(next.token, "north");
  await go(far.token, "north");
  await go(far.token, "up");
  const heard = async ({ token }: { token: string }) =>
    (await call("wait", { token })).value.items
      .filter(({ category }: { category: string }) => category === "sound")
      .map(({ category: _category, eventIds: _ids, ...item }: Record<string, unknown>) => item);
  const { events, replays } = journalOf(running);
  const scope = await guestScope(world.origin, maker.token);
  const post = poster(world.origin);
  const context = async () =>
    (
      await post(
        "/v1/runtime/visitors/state",
        { remember: false, version: 1, ...scope },
        maker.token,
      )
    )
      .json()
      .then((state) => (state as { command: Record<string, unknown> }).command);
  const { partitionRevision } = await context();

  const me = visitor(maker.personaId).name;
  const seen = (text: string) => [
    { text: `${me} is ${text}.`, personId: maker.personaId, placeId: "beacon.hall" },
  ];
  const by = (doing: string, way: string) => [
    { text: `You hear someone ${doing}, by the way “${way}”.` },
  ];
  const cases = [
    {
      words: SHANTY,
      told: "sing aloud toward the Glass",
      doing: "singing",
      at: " toward the Glass",
    },
    { words: KNOCK, told: "knock or bang toward the way “north”", doing: "knocking" },
    { words: HELP, told: "call out", doing: "calling out", tower: true },
    { words: OPEN, told: "sing aloud toward the way “east”", doing: "singing" },
    { words: HUM, told: "hum a tune", doing: "humming", gallery: false },
    {
      words: CLAP,
      told: `clap your hands toward ${visitor(near.personaId).name}`,
      doing: "clapping",
    },
    // The keeper has no model here to answer with: the sound is made all the same, and holds them.
    { words: KEEPER, told: "sing aloud toward Keeper", doing: "singing", at: " toward Keeper" },
  ];
  const aims: Record<string, string> = {
    [KNOCK]: " toward the way “north”",
    [OPEN]: " toward the way “east”",
    [CLAP]: " toward you",
  };
  for (const { words, told, doing, at, gallery = true, tower = false } of cases) {
    const count = (await events()).length;
    const { outcome } = (await call("attempt", { token: maker.token, text: words })).value;
    expect(outcome, words).toMatchObject({ status: "committed", text: `You ${told}.` });
    expect((await events()).slice(count).map(({ type }) => type)).toEqual(
      words === KEEPER ? ["visitor.sound", "exchange.opened"] : ["visitor.sound"],
    );
    // Only a talk begun changes the world's own state.
    if (words !== KEEPER) expect(await context(), words).toMatchObject({ partitionRevision });
    expect(await heard(near), words).toEqual(seen(`${doing}${at ?? aims[words] ?? ""}`));
    expect(await heard(next), words).toEqual(gallery ? by(doing, "south") : []);
    expect(await heard(far), words).toEqual(tower ? by(doing, "down") : []);
  }
  const sounds = (await events()).filter(({ type }) => type === "visitor.sound");
  expect(sounds[0]!.payload).toEqual({
    kind: "sing",
    at: { kind: "thing", objectId: "beacon.glass" },
    spaceId: "beacon.hall",
    carries: 1,
    lengthMs: 30_000,
    witnesses: expect.arrayContaining(["beacon.master"]),
    saw: expect.arrayContaining(["beacon.master"]),
    faint: expect.any(Array),
  });
  // Singing it open opened nothing.
  expect((await go(maker.token, "east")).value.outcome).toMatchObject({ code: "entry-denied" });

  // The same act is a named command over HTTP, whose answer keeps who heard it.
  const named = async (action: object) => {
    const { body } = visitorRequest(scope as never, await context(), {
      kind: "sound",
      action,
    } as VisitorAction);
    const response = await post("/v1/runtime/commands", body, maker.token);
    return { status: response.status, body: (await response.json()) as never };
  };
  const whistled = await named({ kind: "whistle", at: { kind: "exit", exit: "north" } });
  expect(whistled.status).toBe(200);
  expect(decodeCanonicalNode(whistled.body)).toMatchObject({
    outcome: "committed",
    events: [{ type: "visitor.sound", payload: { kind: "whistle", lengthMs: 3000 } }],
  });
  expect(JSON.stringify(whistled.body)).not.toContain("beacon.master");
  expect(await heard(far)).toEqual(by("whistling", "down"));
  const elsewhere = await named({
    kind: "call",
    at: { kind: "persona", personaId: far.personaId },
  });
  expect([elsewhere.status, JSON.stringify(elsewhere.body)]).toEqual([
    409,
    expect.stringContaining("absent"),
  ]);

  // The same attempt sent again finds the sound it made at the keeper, and makes no second one.
  const { body: once } = visitorRequest(scope as never, (await context()) as never, {
    kind: "referee",
    action: KEEPER,
  });
  const count = (await events()).length;
  for (const _ of ["first", "again"])
    expect((await post("/v1/runtime/commands", once, maker.token)).status).toBe(200);
  expect(
    (await events())
      .slice(count)
      .map(({ type }) => type)
      .filter((type) => type === "visitor.sound"),
  ).toHaveLength(1);

  // In the dark, one who stands beside the maker hears the sound but not whose it is.
  await go(maker.token, "north");
  await go(maker.token, "up");
  await heard(far);
  await call("attempt", { token: maker.token, text: HUM });
  expect(await heard(far)).toEqual([{ text: "You hear someone humming here." }]);

  await replays();
});

it("is answered by the resident it is made at, who is told a sound and not the player's words", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "guest-sounds-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const WORDS = "sing a sea shanty to Bettany";
  const prompts: string[] = [];
  const HEARD = "What was that sound of singing like?";
  const MEMORY = "I heard you singing toward me.";
  const model = await growersModel(
    (asked, prompt) => {
      prompts.push(prompt);
      const key = prompt
        .split('\\"key\\":\\"')
        .find((record) => record.includes("singing toward me"))
        ?.split("\\")[0];
      if (asked.includes(HEARD)) return { reply: [{ text: MEMORY, source: key }], command: null };
      const sung = asked.includes("(They are singing, toward you. It is a sound, with no words.)");
      return { reply: [{ text: sung ? "A fine tune!" : "Good day." }], command: null };
    },
    onTestFinished,
    ({ text }) => (text === MEMORY ? "supported_sound" : "no_claim") as "supported",
  );
  const games = path.join(directory, "games");
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const script = { [WORDS]: pick("sing", "1") };
    const worker = bundleLocalWorker(directory);
    const serve = serving(fixture, worker, wickerfold, games, model.origin, script);
    await serve("provision", async (_world, call) => {
      const singer = (await call("play_join")).value;
      const other = (await call("play_join")).value;
      const bettany = { id: "wick.bettany", name: "Bettany Crake", proper: true };
      const sung = (await call("attempt", { token: singer.token, text: WORDS })).value;
      expect(sung.outcome).toMatchObject({
        status: "committed",
        ruling: { act: { kind: "sing", at: bettany.id } },
        text: "You sing aloud toward Bettany Crake.",
        reply: { speaker: bettany, text: "A fine tune!" },
      });
      const { perceived, speech } = (await call("wait", { token: other.token })).value;
      expect(perceived).toContain(
        `${visitor(singer.personaId).name} is singing toward Bettany Crake.`,
      );
      expect(speech).toEqual([
        { speaker: { ...bettany, kind: "inhabitant" }, kind: "say", text: "A fine tune!" },
      ]);
      // She remembers who sang to her; no resident was ever told the player's own words.
      await expect
        .poll(
          async () => {
            const asked = { personId: bettany.id, text: "Did you hear that sound?" };
            await call("talk", { token: singer.token, ...asked });
            return prompts.at(-1);
          },
          { timeout: 60_000, interval: 500 },
        )
        .toMatch(/I heard visitor Player_[a-f0-9]{32} singing toward me/u);
      expect(prompts.join()).not.toContain(singer.personaId);
      expect(prompts.join()).not.toContain(WORDS);
      // The reply offers her memory of it to the one she told, in words where the world has no sound.
      const asked = { token: singer.token, personId: bettany.id, text: HEARD };
      const told = (await call("talk", asked)).value.outcome.reply;
      const { hear } = told.sources.find((source: { memory?: object }) => source.memory);
      expect((await call("play_hear", { token: singer.token, ...hear })).content).toEqual([
        "Clip transcript: wick.bettany’s memory of singing.",
        "Media is off.",
      ]);
      const stranger = await call("play_hear", { token: other.token, ...hear });
      expect(stranger.content).toEqual([]);
    });
  });
});
