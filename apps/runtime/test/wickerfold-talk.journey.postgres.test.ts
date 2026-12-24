// test-tier: 0
// test-seconds: 35
// test-claim: A Wickerfold guest greets a grower through /mcp and HTTP and asks about the well: she
//  answers from what another guest whispered to her, a grower who was not told does not know until he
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
import { growersModel, serving, wickerfold } from "./wickerfold-world.js";

const NEWS = "The well has run sweet since the thaw.";
const WELL = "Good day! What do you know of the well?";

function answer(_asked: string, prompt: string) {
  const told = prompt.includes("I heard Bettany Crake say") ? "Bettany says" : "I was told";
  const reply = prompt.includes(NEWS) ? `${told}: ${NEWS}` : "I have heard nothing of it.";
  return { reply, command: null };
}

it("answers a guest who asks a grower about the well from what that grower has heard", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-talk-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const model = await growersModel(answer, onTestFinished);
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const games = path.join(directory, "games");
    const sql = async (text: string): Promise<string> =>
      (await database.psqlQuery(fixture.tools, fixture.environment, text)).trim();
    const serve = serving(fixture, workerScript, wickerfold, games, model.origin);
    await serve("provision", async (world, call) => {
      const join = async () => (await call("shared_join")).value;
      const [teller, asker] = [await join(), await join()];
      const post = poster(world.origin);
      const scope = await guestScope(world.origin, asker.token);
      const talk = async (text: string, personId = "wick.bettany") =>
        (await call("shared_talk", { token: asker.token, personId, text })).value;
      expect(asker.look.residents).toContainEqual({ id: "wick.bettany", name: "Bettany Crake" });
      expect(asker.look.actions).toContainEqual({ kind: "talk", personId: "wick.bettany" });

      // One guest whispers to Bettany what no one else in the village hears.
      const visit = async (credential: string, action: object) => {
        const seen = { version: 1, ...scope };
        const context = await post("/v1/runtime/visitors/context", seen, credential);
        const identity = await context.json();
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
      await remembers("wick.bettany", NEWS);

      // Corwin was not told. Bettany answers another guest from her memory of the whisper, and he,
      // who heard her say it, knows it from her.
      const bettany = { id: "wick.bettany", name: "Bettany Crake" };
      const corwin = { id: "wick.corwin", name: "Corwin Ashby" };
      const nothing = "I have heard nothing of it.";
      const heard = `I was told: ${NEWS}`;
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
        talkId: expect.any(String),
        text: `You said: ${WELL}`,
        reply: { speaker: bettany, text: heard },
        disclosure: expect.any(String),
      });
      await hears({ kind: "say", speakerId: asker.personaId, text: WELL }, false);
      await hears({ kind: "say", speakerId: bettany.id, text: heard });
      await remembers(corwin.id, heard);
      expect((await talk(WELL, corwin.id)).outcome.reply.text).toBe(`Bettany says: ${NEWS}`);
      // The guest standing by perceives both lines of each talk, each by its own speaker.
      const says = (speaker: object, text: string) => ({ speaker, kind: "say", text });
      const asks = says(visitor(asker.personaId), WELL);
      expect((await call("shared_wait", { token: teller.token })).value.speech).toEqual([
        asks,
        says({ ...corwin, kind: "inhabitant" }, nothing),
        asks,
        says({ ...bettany, kind: "inhabitant" }, heard),
        asks,
        says({ ...corwin, kind: "inhabitant" }, `Bettany says: ${NEWS}`),
      ]);

      // Over HTTP a repeated message is one talk: one turn, and neither line said twice.
      const before = model.turns;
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
      const first = await send();
      expect(first).toEqual([
        200,
        expect.objectContaining({
          reply: { actorId: "wick.corwin", text: `Bettany says: ${NEWS}` },
        }),
      ]);
      expect(await send()).toEqual(first);
      expect(model.turns).toBe(before + 1);
      expect((await call("shared_wait", { token: teller.token })).value.speech).toHaveLength(2);
    });
  });
});
