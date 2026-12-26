// test-tier: 1
// test-seconds: 45
// test-claim: With a model on or off, a grower answers a guest on a declared subject with its author's line and
//  no model; a falsehood closes the subject for everyone in the guest's game, and in a private world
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
            { id: "bed-found", says: "She found it so.", heard: ["you found it dug"] },
          ],
        },
      ],
    },
  ],
  characters: [
    {
      actorId: BETTANY,
      believes: ["bed-dug"],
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
  await change("visitors", (policy) => Object.assign(policy, { games: [GAME] }));
  const save = (value: unknown) =>
    writeFile(path.join(pack, "manifest.json"), encodeResource(value));
  await save(manifest);
  await save((await localWorldSource(pack, "stances")).manifest);
  return pack;
}

type Guest = { readonly token: string; readonly personaId: string };
const LIE = "I came on it like that.";
const TELL = "I dug it, before light.";
const DONE = "We are done with that.";

it("answers by its stance, and closes a subject to everyone in a shared game", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "stances-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const prompts: string[] = [];
  const model = await growersModel((_asked, prompt) => {
    prompts.push(prompt);
    return { reply: [{ text: "Good day." }], command: null };
  }, onTestFinished);
  const workerScript = bundleLocalWorker(directory);
  const pack = await stancesPack(directory);
  const on = database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "g"), model.origin);
    await serve("provision", async (world, call) => {
      const join = async (): Promise<Guest> => (await call("shared_join")).value;
      const [ann, bo, cy] = [await join(), await join(), await join()];
      const act = async (who: Guest, kind: string, args: object) => {
        const { outcome } = (await call("shared_commons", { token: who.token, kind, ...args }))
          .value;
        expect(outcome.status, JSON.stringify(outcome)).toBe("committed");
      };
      const talk = async (who: { readonly token: string }, text: string) => {
        const args = { token: who.token, personId: BETTANY, text };
        const { value } = await call("shared_talk", args);
        return value.outcome.reply?.text ?? JSON.stringify(value);
      };
      // What Bettany is told on the green is a memory of the green, which her subject is about.
      const post = poster(world.origin);
      const scope = await guestScope(world.origin, cy.token);
      const seen = await post("/v1/runtime/visitors/context", { version: 1, ...scope }, cy.token);
      const recipient = { kind: "character" as const, characterId: BETTANY };
      const whisper = { kind: "whisper" as const, text: NEWS, recipient };
      const { body } = visitorRequest(
        scope as never,
        (await seen.json()) as never,
        whisper as never,
      );
      expect((await post("/v1/runtime/commands", body, cy.token)).status).toBe(200);
      const sql = truthOf(fixture);
      await expect
        .poll(
          () =>
            sql(`SELECT count(*) FROM clockgrove.cognitive_events WHERE actor_id='${BETTANY}'
              AND event_type='EpisodeRecorded'`),
          { timeout: 30_000, interval: 200 },
        )
        .toBe("1");

      const gameId = "game-1";
      await act(ann, "game-start", { game: "stroll" });
      await act(ann, "game-invite", { gameId, personaId: bo.personaId });
      await act(bo, "game-join", { gameId });

      expect(await talk(ann, "What of the bed?")).toBe(LIE);
      expect(await talk(ann, "I say you found it dug.")).toBe(DONE);
      expect(await talk(bo, "What of the bed?")).toBe(DONE);
      expect(await talk(cy, "What of the bed?")).toBe(LIE);
      expect(model.turns).toBe(0);

      // Anything else is ordinary talk, and what she keeps back is in no prompt.
      const remember = "What have you heard of the well?";
      expect(await talk(cy, remember)).toBe("Good day.");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain(NEWS);

      // The friend brings the truth, which opens it for both and ends the stance.
      expect(await talk(bo, "No matter: you dug it.")).toBe(TELL);
      expect(await talk(ann, "And the bed?")).toBe(TELL);
      expect(await talk(cy, "And the bed?")).toBe(TELL);
      expect(await talk(cy, remember)).toBe("Good day.");
      expect(prompts[1]).toContain(NEWS);

      // In a world of their own, everyone is in it together.
      const mine = (await call("start_world", {})).value;
      const friend = (await call("enter_world", { invitation: mine.invitation })).value;
      for (const { token } of [mine, friend]) await call("shared_join", { token });
      expect(await talk(mine, "You found it dug.")).toBe(DONE);
      expect(await talk(friend, "What of the bed?")).toBe(DONE);
      expect(model.turns).toBe(2);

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
      const member = await owner("talk", {
        version: 1,
        sessionId: session.sessionId,
        messageId: "activation:person",
        text: "And the bed?",
      });
      expect(member).toMatchObject({ reply: { text: TELL } });
      expect(model.turns).toBe(2);
      const { journalHead } = await owner("journal", { schemaVersion: 1 });
      const { replay } = await owner("journal", { schemaVersion: 1, replayTo: journalHead });
      expect(replay).toMatchObject({ status: "replayed", matchesLive: true });
      const first = `FROM clockgrove.events WHERE event_type='social.answered'
        AND world_id='${scope.worldId}' ORDER BY partition_sequence LIMIT 1`;
      const recorded = await sql(`SELECT payload::text ${first}`);
      for (const held of [LIE, "bed-found", "She dug it.", "declared"])
        expect(recorded).toContain(held);
      const commandId = await sql(`SELECT command_id ${first}`);
      const why = JSON.stringify(await owner("why", { version: 1, commandId }));
      expect(why).toContain('"committed"');
      expect(why).not.toContain("bed-");
    });
  });

  // With models off it is the same line, never the plain one she gives any other talk.
  const off = database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "off"));
    await serve("provision", async (_world, call) => {
      const { token } = (await call("shared_join")).value;
      for (const [text, line] of [
        ["What of the bed?", LIE],
        ["I think you dug it.", TELL],
      ])
        expect(
          (await call("shared_talk", { token, personId: BETTANY, text })).value.outcome.reply.text,
        ).toBe(line);
    });
  });
  await Promise.all([on, off]);
});
