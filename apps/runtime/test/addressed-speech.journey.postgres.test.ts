// test-tier: 1
// test-seconds: 35
// test-claim: Recorded readings distinguish public visitor speech, reports, shouts and gestures from questions a character answers.
// test-reason: The guest tool, room journal and other visitor's feed share a PostgreSQL world.
import { expect, it, type TestContext } from "vitest";
import { guestWorlds, journalOf, line } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

const direct = "Ada, can I have the lantern?";
const report = "ask Ada what we should do next";
const shout = "shout Ada, are you ok?";
const wave = "wave at Ada";
const question = "Can I have the lantern?";
const addressed = "Corrie, can I have the lantern?";
const keeper = "beacon.master";

async function visit({ onTestFinished }: TestContext) {
  const world = await (await guestWorlds(onTestFinished))("speech", true, undefined, {
    policy: ({ entities }) => ({
      entities: entities.map((entity) =>
        entity.id === keeper ? { ...entity, name: "Corrie", proper: true } : entity,
      ),
    }),
    refereeScript: {
      [direct]: act("say", { to: "*" }),
      [report]: act("say", { to: "*", speech: "report" }),
      [shout]: act("say", { to: "*", speech: "excerpt" }, { first: "2", a0_last: "7" }),
      [wave]: act("emote"),
      [addressed]: act("talk", { to: keeper }),
      [question]: act("talk", { to: keeper }),
    },
  });
  const { call } = world;
  const { token, personaId } = (await call("play_join")).value;
  const play = async (words: string) => (await call("play_act", { token, words })).value.outcome;
  const join = async () => (await call("play_join", { name: "Ada" })).value;
  return { world, call, token, personaId, play, join };
}

it("addresses Ada aloud, reports, extracts a shout and shows gestures", async (context) => {
  const { world, call, token, personaId, play, join } = await visit(context);
  const ada = await join();
  expect((await call("play_look", { token })).value.look.residents).toMatchObject([
    { id: keeper, name: "Corrie" },
  ]);
  for (const [words, heard, reason] of [
    [direct, direct, "say these very words aloud to Ada"],
    [report, "I ask Ada what we should do next.", "report what you said aloud to Ada"],
    [
      shout,
      "Ada, are you ok?",
      "speak only the quoted words or the words after an introduction such as “shout” aloud to Ada",
    ],
    [
      wave,
      wave,
      "make a gesture or show a feeling that everyone here sees, told in these very words",
    ],
  ] as const) {
    const outcome = await play(words);
    expect(outcome).toMatchObject({
      status: "committed",
      text: words === wave ? "You wave at Ada." : `You said to Ada: ${heard}`,
      ruling: {
        reason,
        act: words === wave ? { kind: "emote" } : { kind: "say", to: ada.personaId },
      },
    });
    expect(outcome).not.toHaveProperty("reply");
    expect((await call("wait", { token: ada.token })).value.speech).toEqual([
      line(personaId, heard, words === wave ? "emote" : "say"),
    ]);
  }
  const speech = (await journalOf(world).events()).filter((e) => e.type === "VisitorSpeech");
  expect(speech).toHaveLength(4);
  expect(speech[0]!.payload).toEqual({
    kind: "say",
    text: direct,
    spaceId: "beacon.hall",
    witnesses: [keeper],
  });

  for (const text of [
    "shrug my shoulders",
    "wave my lantern at Ada",
    "nods her head",
    "waves and smiles at Ada",
  ]) {
    const { value } = await call("emote", { token, text });
    expect(value.outcome).toMatchObject({ status: "committed", text });
  }
});

it("lets the character answer alone and when addressed beside Ada", async (context) => {
  const { play, join } = await visit(context);
  for (const words of [question, addressed]) {
    if (words === addressed) await join();
    expect(await play(words)).toMatchObject({
      status: "committed",
      text: `You said to Corrie: ${words}`,
      ruling: {
        act: { kind: "talk", to: keeper },
        reason: "say these very words to Corrie, who answers",
      },
      reply: { speaker: { id: keeper } },
    });
  }
});
