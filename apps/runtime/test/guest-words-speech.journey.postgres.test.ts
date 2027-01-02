// test-tier: 1
// test-seconds: 46
// test-claim: The referee can report, extract or keep player speech for an answering resident and a bystander. Named speech keeps the original line.
// test-reason: Exercises the play tool, Worker, PostgreSQL and resident turn together.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, type TestContext } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { line } from "./guest-shared-world.js";
import { type Call, growersModel, serving, wickerfold } from "./wickerfold-world.js";

const indirect = "say hi to Bettany and ask how her day was";
const report = "[Reported speech] say hi to Bettany and ask how her day was";
const hour = "ask Bettany what time it is";
const introduced = "tell Bettany: the gate is open";
const greeting = "Good morning, Bettany!";
const to = "wick.bettany";
const day = "Hello, my day was lovely!";
const gate = "Thanks for the warning!";
const morning = "Good morning!";
const excerpts = [
  ["ask Bettany: the gate is open?", "4", "8", "the gate is open?"],
  ["tell Bettany: 50%", "4", "5", "50%"],
  ['say "Help!"', "3", "4", "Help!"],
  ["tell Bettany: 👍", "4", "4", "👍"],
] as const;
const script = {
  ...Object.fromEntries(
    excerpts.map(([words, first, last]) => [
      words,
      {
        kind: "act",
        act: { kind: "say", speech: "excerpt" },
        answers: { first, a0_last: last },
      },
    ]),
  ),
  [indirect]: { kind: "act", act: { kind: "talk", to, speech: "report" } },
  [hour]: { kind: "act", act: { kind: "talk", to, speech: "report" } },
  [introduced]: {
    kind: "act",
    act: { kind: "talk", to, speech: "excerpt" },
    answers: { first: "4", a0_last: "7" },
  },
  [greeting]: { kind: "act", act: { kind: "talk", to } },
};

async function visit(
  { onTestFinished }: TestContext,
  play: (call: Call, prompts: string[]) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "spoken-words-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const prompts: string[] = [];
  const model = await growersModel(
    (asked) => {
      prompts.push(asked);
      const text = asked.includes(report)
        ? day
        : asked.includes("the gate is open")
          ? gate
          : asked.includes(greeting)
            ? morning
            : "Hello!";
      return { reply: [{ text }], command: null };
    },
    onTestFinished,
    () => "no_claim" as "supported",
  );
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      bundleLocalWorker(directory),
      wickerfold,
      path.join(directory, "games"),
      model.origin,
      script,
    );
    await serve("provision", (_world, call) => play(call, prompts));
  });
}

it("reports a question, extracts a line and keeps a greeting through play_act", async (context) => {
  await visit(context, async (call, prompts) => {
    const { token, personaId } = (await call("play_join")).value;
    const other = (await call("play_join")).value;
    for (const [words, prompt, reply] of [
      [hour, "[Reported speech] ask Bettany what time it is", "Hello!"],
      [indirect, report, day],
      [introduced, "the gate is open", gate],
      [greeting, greeting, morning],
    ] as const) {
      const heard = words === introduced ? "the gate is open" : words;
      const { outcome } = (await call("play_act", { token, words })).value;
      expect(outcome).toMatchObject({
        status: "committed",
        text: `You said to Bettany Crake: ${heard}`,
        ruling: { act: { kind: "talk", to } },
        reply: { speaker: { id: to }, text: reply },
      });
      expect(prompts.at(-1)).toContain(prompt);
      expect(prompts.at(-1)).not.toContain(introduced);
      const bystander = (await call("wait", { token: other.token })).value;
      expect(bystander.speech).toEqual([
        line(personaId, heard),
        {
          kind: "say",
          speaker: { id: to, name: "Bettany Crake", proper: true, kind: "inhabitant" },
          text: reply,
        },
      ]);
    }
  });
});

it("preserves punctuation and symbols at excerpt boundaries", async (context) => {
  await visit(context, async (call) => {
    const { token, personaId } = (await call("play_join")).value;
    const other = (await call("play_join")).value;
    for (const [words, , , heard] of excerpts) {
      const { outcome } = (await call("play_act", { token, words })).value;
      expect(outcome).toMatchObject({ status: "committed", text: `You said: ${heard}` });
      expect((await call("wait", { token: other.token })).value.speech).toEqual([
        line(personaId, heard),
      ]);
    }
  });
});

it("keeps named Say, Talk and Whisper literal", async (context) => {
  await visit(context, async (call, prompts) => {
    const { token, personaId } = (await call("play_join")).value;
    const other = (await call("play_join")).value;
    for (const action of [
      { kind: "say" },
      { kind: "talk", personId: to },
      { kind: "whisper", personId: other.personaId },
    ]) {
      const { outcome } = (await call("play_act", { token, action: { ...action, text: indirect } }))
        .value;
      expect(outcome.status).toBe("committed");
      const { speech } = (await call("wait", { token: other.token })).value;
      expect(speech[0]).toEqual(
        action.kind === "whisper"
          ? { ...line(personaId, indirect, "whisper"), private: true }
          : line(personaId, indirect),
      );
      if (action.kind === "talk") {
        expect(prompts.at(-1)).toContain(indirect);
        expect(prompts.at(-1)).not.toContain(report);
      }
    }
  });
});
