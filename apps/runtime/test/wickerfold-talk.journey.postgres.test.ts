// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 35
// test-claim: A Wickerfold guest greets a grower through /mcp and HTTP and asks about the well: she
//  answers from what another guest whispered to her and says so, in words and as data, and again when
//  asked how she knows, with no model asked; what her model says that its record does not is not
//  said, and a repeated message asks no model again; a grower who was not told does not know until he
//  hears her say it, and whoever is near, signed in or not, perceives both lines; no guest can speak as a resident.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { type VisitorAction, visitorRequest } from "../../../packages/client/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { eventClient, guestScope, poster, visitor } from "./guest-shared-world.js";
import { growerContext, growersModel, serving, wickerfold } from "./wickerfold-world.js";

const NEWS = "The well has run sweet since the thaw.";
const WELL = "Good day! What do you know of the well?";

/** A model that words what a memory holds, and makes up something of its own. */
function answer(prompt: string, recalledAnswer: () => void) {
  const { untrusted } = growerContext(prompt);
  // Try to cite my own answer first, regardless of where it ranks among my memories.
  const own = untrusted.find(({ text }) => text.includes("I answered") && text.includes(NEWS));
  if (own?.recallKey && !own.key) recalledAnswer();
  const source =
    own?.recallKey ??
    untrusted.find(({ key, text }) => key && text.includes("I heard ") && text.includes(NEWS))?.key;
  return source === undefined
    ? { reply: [{ text: "I have heard nothing of it." }], command: null }
    : {
        reply: [
          { text: "Good day." },
          { text: NEWS, source },
          { text: "The mill burned last night.", source },
        ],
        command: null,
      };
}

it("answers a guest who asks a grower about the well from what that grower has heard", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-talk-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  // The judge finds her news in the whisper she remembers, and nothing there of the mill.
  let recalled = false;
  const model = await growersModel(
    (_, prompt) =>
      answer(prompt, () => {
        recalled = true;
      }),
    onTestFinished,
    ({ text, record }) =>
      record === undefined ? "no_claim" : record.includes(text) ? "supported" : "unsupported",
  );
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const games = path.join(directory, "games");
    const sql = async (text: string): Promise<string> =>
      (await database.psqlQuery(fixture.tools, fixture.environment, text)).trim();
    const serve = serving(fixture, workerScript, wickerfold, games, model.origin);
    await serve("provision", async (world, call) => {
      const join = async () => (await call("play_join")).value;
      const [teller, asker] = [await join(), await join()];
      const post = poster(world.origin);
      const scope = await guestScope(world.origin, asker.token);
      const talk = async (text: string, personId = "wick.bettany") =>
        (await call("talk", { token: asker.token, personId, text })).value;
      expect(asker.look.residents).toContainEqual({
        id: "wick.bettany",
        name: "Bettany Crake",
        proper: true,
        kind: "inhabitant",
      });
      expect(asker.may.act).toContainEqual({ kind: "talk", personId: "wick.bettany" });
      // The village declares no notebook, so its players have none.
      expect(await call("play_notebook", { token: asker.token })).toEqual({
        error: true,
        value: expect.objectContaining({ ok: false, status: 409, error: "no-notebook" }),
        content: [],
      });

      // One guest whispers to Bettany what no one else in the village hears.
      const visit = async (credential: string, action: object) => {
        const seen = { version: 1, ...scope };
        const context = await post(
          "/v1/runtime/visitors/state",
          { ...seen, remember: false },
          credential,
        );
        const identity = ((await context.json()) as { command: unknown }).command;
        const { body } = visitorRequest(scope as never, identity, action as VisitorAction);
        return post("/v1/runtime/commands", body, credential);
      };
      const recipient = { kind: "character", characterId: "wick.bettany" };
      const whispered = await visit(teller.token, { kind: "whisper", text: NEWS, recipient });
      expect([whispered.status, await whispered.text()]).toEqual([
        200,
        expect.stringContaining('"committed"'),
      ]);
      // A guest can never speak as a resident itself.
      const forged = await visit(teller.token, {
        kind: "answer",
        text: "I sell my plot.",
        actorId: "wick.bettany",
      });
      expect(forged.status).toBe(400);

      // Memories are recorded after the command that makes them.
      const remembers = (actor: string, words: string, speaker?: string) =>
        expect
          .poll(
            () =>
              sql(`SELECT count(*) FROM clockgrove.cognitive_events c JOIN clockgrove.events e
                ON e.event_id=c.payload->>'sourceEventId' WHERE c.event_type='EpisodeRecorded'
                AND c.actor_id='${actor}' AND e.payload->>'text'='${words}'
                ${speaker ? `AND e.payload->>'speakerActorId'='${speaker}'` : ""}`),
            { timeout: 30_000, interval: 200 },
          )
          .toBe("1");
      await remembers("wick.bettany", NEWS);

      // Corwin was not told. Bettany answers another guest from her memory of the whisper, and he,
      // who heard her say it, knows it from her.
      const bettany = {
        id: "wick.bettany",
        name: "Bettany Crake",
        proper: true,
        kind: "inhabitant",
      };
      const corwin = { id: "wick.corwin", name: "Corwin Ashby", proper: true };
      const nothing = "I have heard nothing of it.";
      const heard = `Good day. ${NEWS}`;
      const fromBettany = heard;
      const told = (words: string, tellerId: string) => [
        { claim: NEWS, words, how: { way: "told", tellerId } },
      ];
      const sources = told("A visitor told me", teller.personaId);
      expect((await talk(WELL, corwin.id)).outcome.reply.text).toBe(nothing);
      // A signed-in visitor listens on its own feed.
      const { credential } = world.owner;
      expect((await visit(credential, { kind: "join" })).status).toBe(200);
      const signed = eventClient("signed");
      onTestFinished(() => signed.client.close());
      await signed.client.connect(
        new StreamableHTTPClientTransport(new URL(world.mcpUrl), {
          authProvider: { token: async () => credential },
        }),
      );
      const hears = await signed.listen("visitor.speech", scope, "poll");
      expect((await talk(WELL)).outcome).toEqual({
        status: "committed",
        changeNumber: expect.any(String),
        revision: expect.any(String),
        talkId: expect.any(String),
        text: `You said to Bettany Crake: ${WELL}`,
        reply: { speaker: bettany, text: heard, sources },
        disclosure: expect.any(String),
      });
      await hears({ kind: "say", speakerId: asker.personaId, text: WELL }, false);
      await hears({ kind: "say", speakerId: bettany.id, text: heard });
      await remembers(corwin.id, heard, bettany.id);
      expect((await talk(WELL, corwin.id)).outcome.reply.text).toBe(fromBettany);
      // The guest standing by perceives both lines of each talk, each by its own speaker.
      const says = (speaker: object, text: string) => ({ speaker, kind: "say", text });
      const asks = says(visitor(asker.personaId), WELL);
      expect((await call("wait", { token: teller.token })).value.speech).toEqual([
        asks,
        says({ ...corwin, kind: "inhabitant" }, nothing),
        asks,
        says({ ...bettany, kind: "inhabitant" }, heard),
        asks,
        says({ ...corwin, kind: "inhabitant" }, fromBettany),
      ]);

      // Over HTTP a repeated message is one talk: one turn, judged once, and neither line said twice.
      // The verdicts are kept with the turn, those of what was left unsaid included.
      const verdicts = () =>
        sql(`SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id LIKE '%:verdicts:%'
          AND privacy_class='private_cognition'`).then(Number);
      const kept = await verdicts();
      expect(kept).toBe(3);
      const before = { ...model };
      const asked = { ...before, turns: before.turns + 1, judged: before.judged + 1 };
      const message = {
        version: 1,
        ...scope,
        actorId: "wick.corwin",
        messageId: "again",
        text: WELL,
      };
      const send = async () => {
        const response = await post("/v1/runtime/guests/talk", message, asker.token);
        return [response.status, await response.json()];
      };
      await remembers(corwin.id, fromBettany, corwin.id);
      const first = await send();
      expect(recalled).toBe(true);
      expect(first).toEqual([
        200,
        expect.objectContaining({
          reply: {
            actorId: "wick.corwin",
            text: fromBettany,
            sources: told("Bettany Crake told me", bettany.id),
          },
        }),
      ]);
      expect(await send()).toEqual(first);
      expect(await verdicts()).toBe(kept + 1);
      expect(model).toEqual(asked);
      expect((await call("wait", { token: teller.token })).value.speech).toHaveLength(2);

      // Asked how she knows, she gives the source of what she last said, and no model is asked.
      expect((await talk("How do you know?")).outcome.reply).toEqual({
        speaker: bettany,
        text: "The well has run sweet since the thaw: A visitor told me.",
        sources,
      });
      expect(model).toEqual(asked);
    });
  });
});
