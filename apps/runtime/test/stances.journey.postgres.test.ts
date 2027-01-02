// test-tier: 1
// test-seconds: 81
// test-claim: With a model on or off, a grower answers a guest on a declared subject with its author's line and
//  ordinary follow-up answers unless asked to repeat; a falsehood closes the subject for everyone in the guest's game, and in a private world
//  for all in it, but for nobody else, until one of them brings the truth; what it keeps back reaches
//  no prompt till then, and the journal replays.
// test-reason: The answer crosses /mcp, the resident's turn, the place's owner, the journal and recall.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { localWorldSource } from "../local/world-pack.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { growersModel, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const BETTANY = "wick.bettany";
const GREEN = "wick.village";
const NEWS = "The well has run sweet since the thaw.";
const STANCES = {
  schemaVersion: 1,
  subjects: [
    {
      id: "bed",
      about: [GREEN],
      asked: ["the bed"],
      facts: [
        {
          id: "bed",
          claims: [
            { id: "bed-dug", says: "She dug it.", heard: ["you dug it"], true: true },
            {
              id: "bed-found",
              says: "She found it so.",
              heard: ["you found it dug", "you did not dig it"],
            },
          ],
        },
      ],
    },
    {
      id: "gate",
      asked: ["the gate"],
      facts: [
        {
          id: "paint",
          claims: [
            { id: "gate-blue", says: "It is blue.", heard: ["painted blue"], true: true },
            // A multilingual menu whose UTF-8 request exceeds 64 KiB.
            ...["赤", "白", "黄", "黒"].map((colour, i) => ({
              id: `gate-colour-${i}`,
              says: `門の色は${colour}です。`,
              heard: Array.from(
                { length: 32 },
                (_, j) => `${j}番の門は${colour}です。${"遠くからも見えます。".repeat(9)}`,
              ),
            })),
          ],
        },
      ],
    },
  ],
  characters: [
    {
      actorId: BETTANY,
      believes: ["bed-dug", "gate-blue"],
      subjects: [
        {
          subject: "bed",
          stance: "lie",
          claim: "bed-found",
          line: { says: "I came on it like that.", claims: ["bed-found"] },
          tell: { says: "I dug it, before light.", claims: ["bed-dug"] },
          closed: { says: "We are done with that.", claims: [] },
          ends: { heard: "any" },
        },
      ],
    },
  ],
};
const GAME = {
  id: "stroll",
  name: "Stroll",
  about: "Two go round the village.",
  players: { min: 2, max: 2 },
  start: { on: "players" },
  endings: [
    {
      id: "late",
      name: "late",
      how: "It gets late.",
      says: "It is late.",
      when: { is: "elapsed", ms: 3_600_000_000 },
      result: "neither",
    },
  ],
};

/** Wickerfold with `STANCES` and `GAME`, written under `directory`. */
async function stancesPack(directory: string) {
  const pack = path.join(directory, "pack");
  await cp(wickerfold, pack, { recursive: true });
  const read = async (name: string) =>
    decodeResource(await readFile(path.join(pack, name)), name) as any;
  const manifest = await read("manifest.json");
  const change = async (name: string, edit: (policy: any) => void) => {
    const file = `policies/${name}.json`;
    const policy = await read(`resources/${file}`);
    edit(policy);
    const bytes = encodeResource(policy);
    await writeFile(path.join(pack, "resources", file), bytes);
    manifest.policies.find((entry: { path: string }) => entry.path === file).sha256 =
      await sha256Hex(bytes);
  };
  await change("behavior", ({ policy }) => Object.assign(policy, { stances: STANCES }));
  await change("visitors", (policy) => {
    policy.games = [GAME];
    policy.entities.find(({ id }: { id: string }) => id === BETTANY).manner = {
      knew: [{ question: FOLLOW_UP, answer: "Time for tea." }],
    };
  });
  const save = (value: unknown) =>
    writeFile(path.join(pack, "manifest.json"), encodeResource(value));
  await save(manifest);
  await save((await localWorldSource(pack, "stances")).manifest);
  return pack;
}

type Guest = { readonly token: string; readonly personaId: string };
const FOLLOW_UP = "What did you mean by that about the bed?";
const LIE = "I came on it like that.";
const TELL = "I dug it, before light.";
const DONE = "We are done with that.";

it("answers by its stance, and closes a subject to everyone in a shared game", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "stances-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const prompts: string[] = [];
  const readings: string[] = [];
  const dug = "Your spade cut that furrow";
  const negative = "You did not dig it";
  const found = "It was already tilled when you arrived";
  const model = await growersModel(
    (asked, prompt) => {
      prompts.push(prompt);
      if (asked.includes("What did you mean"))
        return { reply: [{ text: LIE }, { text: "It was dug." }], command: null };
      return { reply: [{ text: "Good day." }], command: null };
    },
    onTestFinished,
    undefined,
    (body) => {
      const { stateParts, questions } = JSON.parse(body);
      if (!questions?.s0?.instructions?.includes("the bed")) return undefined;
      const { message } = JSON.parse(stateParts[0].text) as { message: string };
      readings.push(body);
      const assertion = !message.endsWith("?") && !message.startsWith("It is not true");
      const choice = message.startsWith("I say")
        ? "c2" // Outside this fact's menu.
        : !assertion
          ? "none"
          : message.includes(dug)
            ? "c0"
            : message.includes(negative) ||
                message.includes(found) ||
                message.includes("It was tilled already") ||
                message.includes("You found it dug.")
              ? "c1"
              : "none";
      return Response.json({
        answers: {
          q: { type: "choice", choice },
          repeat: { type: "boolean", probability: message.includes("missed those words") ? 1 : 0 },
          s0: {
            type: "boolean",
            probability:
              choice === "none" &&
              !message.includes("well?") &&
              !message.includes("again?") &&
              !message.includes("missed those words")
                ? 0.5
                : 0.1,
          },
          s1: { type: "boolean", probability: 0 },
          ...(!message.startsWith("No matter") && { f1_0: { type: "choice", choice: "none" } }),
        },
        usage: { inputTokens: 100, outputTokens: 4 },
        providerMetadata: { gateway: { cost: "0.000014" } },
      });
    },
  );
  const workerScript = bundleLocalWorker(directory);
  const pack = await stancesPack(directory);
  const on = database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "g"), model.origin);
    await serve("provision", async (world, call) => {
      const join = async (): Promise<Guest> => (await call("play_join")).value;
      const ann: Guest = (await call("play_join", { name: "Hazel Pippin" })).value;
      const [bo, cy] = [await join(), await join()];
      const act = async (who: Guest, kind: string, args: object) => {
        const { outcome } = (await call("action", { token: who.token, kind, ...args })).value;
        expect(outcome.status, JSON.stringify(outcome)).toBe("committed");
      };
      const talk = async (who: { readonly token: string }, text: string) => {
        const args = { token: who.token, personId: BETTANY, text };
        const { value } = await call("talk", args);
        return value.outcome.reply?.text ?? JSON.stringify(value);
      };
      // What Bettany is told on the green is a memory of the green, which her subject is about.
      const post = poster(world.origin);
      const scope = await guestScope(world.origin, cy.token);
      const seen = await post(
        "/v1/runtime/visitors/state",
        { remember: false, version: 1, ...scope },
        cy.token,
      );
      const recipient = { kind: "character" as const, characterId: BETTANY };
      const whisper = { kind: "whisper" as const, text: `${NEWS} Hazel Pippin saw it.`, recipient };
      const { body } = visitorRequest(
        scope as never,
        ((await seen.json()) as { command: unknown }).command,
        whisper as never,
      );
      expect((await post("/v1/runtime/commands", body, cy.token)).status).toBe(200);
      const sql = truthOf(fixture);
      await expect
        .poll(
          () =>
            sql(`SELECT count(*) FROM clockgrove.cognitive_events WHERE actor_id='${BETTANY}'
              AND event_type='EpisodeRecorded' AND payload #>> '{salience,reason}'='participant'`),
          { timeout: 30_000, interval: 200 },
        )
        .toBe("1");

      const gameId = "game-1";
      await act(ann, "game-start", { game: "stroll" });
      await act(ann, "game-invite", { gameId, personaId: bo.personaId });

      expect(await talk(ann, `Hazel Pippin ${ann.personaId} What of the bed?`)).toBe(LIE);
      expect(readings[0]).not.toContain("Hazel Pippin");
      expect(readings[0]).not.toContain(ann.personaId);
      expect(readings[0]).toMatch(/(Player_[a-f0-9]{32}) \1 What of the bed/u);
      expect(
        await sql(`SELECT count(*) FROM clockgrove.feature_model_calls
          WHERE world_id='${scope.worldId}' AND evidence->>'feature'='stance-hearing'
          AND evidence->>'decision'='completed' AND evidence->>'costMicrousd'='14'
          AND (evidence->>'reservedMicrousd')::integer >= 14`),
      ).toBe("1");
      expect(await talk(ann, "I say you found it dug.")).toBe(DONE);
      expect(await talk(bo, "What of the bed?")).toBe(LIE);
      await act(bo, "game-join", { gameId });
      expect(await talk(bo, "What of the bed?")).toBe(DONE);
      expect(await talk(bo, "Say again?")).toBe(DONE);
      expect(await talk(ann, "Why won't you talk about the bed?")).toBe(DONE);
      expect(await talk(cy, "What of the bed?")).toBe(LIE);
      expect(readings).toHaveLength(7);
      expect(model.turns).toBe(0);
      for (const prompt of readings) {
        expect(Buffer.byteLength(prompt)).toBeGreaterThan(65_536);
        const { questions } = JSON.parse(prompt);
        expect(questions.q.instructions).toContain(
          "An explicit negative wording counts as an assertion",
        );
        expect(questions.q.instructions).toContain("player wordings reverse those roles");
        expect(questions).toMatchObject({
          s0: { type: "boolean", instructions: expect.stringContaining("you did not dig it") },
          s1: { type: "boolean", instructions: expect.stringContaining("the gate") },
          q: {
            type: "choice",
            criteria: {
              none: "The player states none of them.",
              c0: "Character: She dug it. Player: you dug it",
              c1: "Character: She found it so. Player: you found it dug / you did not dig it",
            },
          },
          f1_0: { type: "choice", criteria: { c2: expect.stringContaining("painted blue") } },
        });
        for (const hidden of [NEWS, "bed-dug", "bed-found", "believes", "stance", LIE, TELL, DONE])
          expect(prompt).not.toContain(hidden);
        for (const choice of ["She dug it.", "She found it so."]) expect(prompt).toContain(choice);
      }
      // A missing second fact invalidates even the first answer ("none").
      expect(await talk(await join(), "No matter: you found it dug.")).toBe(DONE);
      expect(await talk(cy, "Say that again?")).toBe(LIE);
      expect(await talk(cy, "I missed those words, could I hear them?")).toBe(LIE);
      expect(model.turns).toBe(0);
      expect(await talk(cy, FOLLOW_UP)).toBe("It was dug.");
      expect(prompts[0]).toContain(LIE);
      expect(prompts[0]).not.toContain(NEWS);
      expect(await talk(cy, "Say that again?")).toBe("Good day.");
      expect(await talk(cy, dug + "?")).toBe("Good day.");
      expect(await talk(cy, "It is not true that " + dug + ".")).toBe("Good day.");
      expect(await talk(cy, negative + "?")).toBe("Good day.");
      expect(await talk(cy, "It is not true that " + negative + ".")).toBe("Good day.");
      expect(await talk(await join(), negative + ".")).toBe(DONE);
      expect(await talk(await join(), found + ".")).toBe(DONE);

      expect(await talk(await join(), `Hazel Pippin heard ${ann.personaId} says ${found}.`)).toBe(
        DONE,
      );
      expect(readings.at(-1)).toMatch(/(Player_[a-f0-9]{32}) heard \1 says It was already tilled/u);

      expect(
        await talk(
          await join(),
          "It was tilled already according to Hazel Pippin. It was tilled already according to Player.",
        ),
      ).toBe(DONE);

      // Anything else is ordinary talk, and what she keeps back is in no prompt.
      const remember = "What have you heard of the well?";
      expect(await talk(cy, remember)).toBe("Good day.");
      expect(prompts).toHaveLength(7);
      for (const prompt of prompts) expect(prompt).not.toContain(NEWS);

      // The friend brings the truth, which opens it for both and ends the stance.
      expect(await talk(bo, dug + ".")).toBe(TELL);
      expect(await talk(bo, "No matter: you dug it.")).toBe(TELL);
      expect(await talk(ann, "And the bed?")).toBe(TELL);
      expect(await talk(cy, "And the bed?")).toBe(TELL);
      expect(await talk(cy, remember)).toBe("Good day.");
      expect(prompts[7]).toContain(NEWS);
      expect(prompts[7]).not.toContain("Hazel Pippin");
      expect(prompts[7]).not.toContain(ann.personaId);
      expect(prompts[7]).toMatch(/Player_[a-f0-9]{32} saw it/u);

      // In a world of their own, everyone is in it together.
      const mine = (await call("play_start", {})).value;
      const friend = (await call("play_join", { invitation: mine.invitation })).value;
      for (const { token } of [mine, friend]) await call("play_join", { token });
      expect(await talk(mine, "You found it dug.")).toBe(DONE);
      expect(await talk(friend, "What of the bed?")).toBe(DONE);
      expect(model.turns).toBe(8);

      // The journal holds what she said beside what she believes, and replays; `why` tells neither.
      const { credential } = world.owner;
      const owner = async (route: string, body: object) =>
        (await post(`/v1/runtime/${route}`, { ...scope, ...body }, credential)).json() as Promise<{
          readonly journalHead?: number;
          readonly replay?: object;
        }>;
      // A member's own words are theirs whatever they name the message.
      const session = (await owner("conversations/create", { version: 1, actorId: BETTANY })) as {
        readonly sessionId: string;
      };
      const message = {
        version: 1,
        sessionId: session.sessionId,
        messageId: "activation:person",
        text: "And the bed?",
      };
      const member = await owner("talk", message);
      const calls = readings.length;
      expect(await owner("talk", message)).toMatchObject({ reply: { text: TELL } });
      expect(readings).toHaveLength(calls);
      expect(member).toMatchObject({ reply: { text: TELL } });
      expect(model.turns).toBe(8);
      const { journalHead } = await owner("journal", { schemaVersion: 1 });
      const { replay } = await owner("journal", { schemaVersion: 1, replayTo: journalHead });
      expect(replay).toMatchObject({ status: "replayed", matchesLive: true });
      const first = `FROM clockgrove.events WHERE event_type='social.answered'
        AND world_id='${scope.worldId}' ORDER BY partition_sequence LIMIT 1`;
      const recorded = await sql(`SELECT payload::text ${first}`);
      for (const held of [LIE, "bed-found", "She dug it.", "declared"])
        expect(recorded).toContain(held);
      const events = await sql(`SELECT string_agg(payload::text,' ') FROM clockgrove.events
        WHERE event_type='social.answered' AND world_id='${scope.worldId}'`);
      for (const value of ["wording", "perplexity/pplx-decider-v1.3", "heard-false", "heard-true"])
        expect(events).toContain(value);
      for (const privateWords of [dug, found, "No matter"])
        expect(events).not.toContain(privateWords);
      expect(
        await sql(`SELECT count(*) FROM clockgrove.events WHERE event_type='social.answered'
        AND world_id='${scope.worldId}' AND payload::text LIKE '%perplexity/pplx-decider-v1.3%'
        AND payload::text LIKE '%heard-true%' AND payload::text LIKE '%ends%'`),
      ).toBe("1");
      const commandId = await sql(`SELECT command_id ${first}`);
      const why = JSON.stringify(await owner("why", { version: 1, commandId }));
      expect(why).toContain('"committed"');
      expect(why).not.toContain("bed-");
      await sql(`INSERT INTO clockgrove.usage_budgets
        (tenant_id,world_id,timeline_id,space_id,scope,category,quantity,period,max_quantity,principal_id)
        SELECT tenant_id,world_id,timeline_id,space_id,'world','model_call','calls','total',0,principal_id
        FROM clockgrove.usage_events WHERE world_id='${scope.worldId}' AND resource='stance.hearing' LIMIT 1`);
      expect(await talk(cy, "You found it dug.")).toBe(DONE);
      expect(readings).toHaveLength(calls);
    });
  });

  // With models off it is the same line, never the plain one she gives any other talk.
  const off = database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "off"));
    await serve("provision", async (_world, call) => {
      const { token } = (await call("play_join")).value;
      for (const [text, line] of [
        ["What of the bed?", LIE],
        ["Say that again?", LIE],
        ["Sorry, can you say that again?", LIE],
        ["One more time?", LIE],
        ["Can you say that one more time?", LIE],
        ["Thanks for the bed. What about the gate?", "It is blue."],
        ["Tell me about the bed again.", LIE],
        ["I think you dug it.", TELL],
      ])
        expect(
          (await call("talk", { token, personId: BETTANY, text })).value.outcome.reply.text,
        ).toBe(line);
    });
  });
  await Promise.all([on, off]);
});
