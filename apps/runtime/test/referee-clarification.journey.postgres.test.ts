// test-tier: 1
// test-seconds: 55
// test-claim: A menu reply preserves speech and private writing, and the next act references the visitor's own line.
// test-reason: The shared play tool routes resident replies and held writing through distinct commands and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { act, blanks, PHOTO } from "./guest-word-case.js";
import { wickerfold } from "./wickerfold-world.js";

it("keeps the player's question and addressee after a single nomination and resident reply", async ({
  onTestFinished,
}) => {
  const words = "Where were you last night?";
  const name = "say these very words to Bettany Crake, who answers";
  const next = "Ask her again.";
  const talk = act("talk", { to: "wick.bettany" });
  const garden = await (await guestWorlds(onTestFinished))("talk", true, wickerfold, {
    refereeScript: {
      [words]: [
        { kind: "which" },
        talk,
        { kind: "none", absentAct: { ...talk.act, speech: "report" } },
      ],
      [name]: talk,
      [next]: { ...act("say"), previous: { act: { ...talk.act, spaceId: "wick.village" }, words } },
    },
  });
  const { token } = (await garden.call("play_join")).value;
  const play = async (words: string) =>
    (await garden.call("play_act", { token, words })).value.outcome;
  expect(await play(words)).toEqual({
    status: "refused",
    code: "no-effect",
    reason: `Which do you mean: ${name}?`,
  });
  expect(await play(name)).toMatchObject({
    status: "committed",
    reply: { speaker: { id: "wick.bettany" } },
  });
  expect(
    (await journalOf(garden).events())
      .filter((e) => e.type === "VisitorSpeech")
      .map((e) => e.payload),
  ).toMatchObject([
    { text: words, dialogue: { residentId: "wick.bettany" } },
    { speakerActorId: "wick.bettany" },
  ]);
  expect(await play(next)).toMatchObject({ status: "committed", ruling: { act: { kind: "say" } } });
});

it("withholds ambiguous writing and takes its words from the original sentence across retries", async ({
  onTestFinished,
}) => {
  const words = "I write Marigold on the print.";
  const name = "write on Print";
  const write = act("write", { target: "*" }, blanks({ a0_first: "3", a0_last: "3" }));
  let move: (exit: string) => Promise<void>;
  const race = (exit: string) => ({ kind: "none", during: `https://friend.test/${exit}` });
  const world = await (await guestWorlds(onTestFinished))("writing", true, undefined, {
    outbound: async (request) => {
      await move(new URL(request.url).pathname.slice(1));
      return new Response("done");
    },
    policy: {
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
    },
    refereeScript: {
      [words]: [race("north"), { kind: "which" }, write, act("say"), { kind: "none" }, write],
      [name]: [race("south"), write],
    },
  });
  const { call } = world;
  const { token } = (await call("play_join")).value;
  await call("say", { token, text: "Hello." });
  const { read } = journalOf(world);
  const [guest] = await read(
    "SELECT tenant_id,world_id,principal_id FROM clockgrove.events WHERE event_type='VisitorSpeech'",
  );
  await read(
    `INSERT INTO clockgrove.media_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
    VALUES ($1,$2,$3,$4,'photo','words','A pier in the rain.')`,
    [...Object.values(guest!), PHOTO],
    guest!.principal_id,
  );
  const target = (await call("bring", { token, item: PHOTO })).value.outcome.thingId;
  const friend = (await call("play_join")).value.token;
  const moves: string[] = [];
  move = async (exit) => {
    const action = { kind: "go", exit };
    expect((await call("play_act", { token: friend, action })).value.outcome).toMatchObject({
      status: "committed",
    });
    moves.push(exit);
  };
  expect((await call("play_act", { token, words })).value.outcome).toEqual({
    status: "refused",
    code: "no-effect",
    reason: `Which do you mean: ${name}; or say these very words aloud to everyone here?`,
  });
  expect((await call("play_recap", { token })).value.attempts.at(-1)).toEqual({
    words: null,
    interpretation: { kind: "undecided" },
  });
  expect((await call("play_act", { token, words: name })).value.outcome).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "write", target } },
  });
  expect(moves).toEqual(["north", "south"]);
  expect((await call("play", { token, target })).value.media.words).toBe(
    "Written on it: “Marigold”\nA pier in the rain.",
  );
});
