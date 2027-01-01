// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 40
// test-claim: A Wickerfold grower a guest asks waters her plot, accepts its trade and declines what her
//  world refuses her, and answers for no claim that went unheard, with it or past what is said aloud; a muted guest is refused; past the owner's budget or with models off she says
//  her author's plain line, and only the owner's run records why.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { poster } from "./guest-shared-world.js";
import { growersModel, STILE, serving, wickerfold } from "./wickerfold-world.js";

const HELLO = "Good day to you!";
const PLAIN = "I must see to my quickcress first. Ask me again by and by.";

/** What a guest is told whenever she has no other answer: the same whatever the cause. */
const plainly = {
  status: "committed",
  changeNumber: expect.any(String),
  revision: expect.any(String),
  talkId: expect.any(String),
  text: `You said to Bettany Crake: ${HELLO}`,
  reply: {
    speaker: { id: "wick.bettany", name: "Bettany Crake", proper: true, kind: "inhabitant" },
    text: PLAIN,
    sources: [
      {
        claim: PLAIN,
        words: "I've always known it",
        how: { way: "told", tellerId: "pack-author" },
      },
    ],
  },
  disclosure: expect.any(String),
};

const act = (text: string, input: object) => ({
  reply: [{ text }] as { text: string; source?: string }[],
  command: {
    capability: "world.command",
    input: JSON.stringify({ actorId: "wick.bettany", ...input }),
  },
});
const water = (plot: string) => ({
  type: "plot.water",
  plotId: `wick.plot-${plot}`,
  fromObjectId: "wick.can-bettany",
});

function answer(asked: string, prompt: string) {
  if (asked.includes("An impossible answer")) return { reply: false };
  if (asked.includes("Who can hear us"))
    return {
      reply: [
        { text: /in a private conversation/u.test(prompt) ? "Only we two." : "Anyone near us." },
      ],
      command: null,
    };
  if (asked.includes("water your plot")) return act("Gladly.", water("bettany"));
  if (asked.includes("water Dellis's plot")) {
    const [, source, label] = /- (wick[.][\w-]+): ([^(\\]+) [(]/u.exec(prompt)!;
    const watering = act("With pleasure.", water("dellis"));
    return { ...watering, reply: [...watering.reply, { text: `${label} is here.`, source }] };
  }
  if (asked.includes("Tell me all")) {
    const [first, last] = [...prompt.matchAll(/- (wick[.][\w-]+): ([^(\\]+) [(]/gu)];
    const filler = { text: `Well, ${"on and on ".repeat(38)}so it goes.` };
    return {
      reply: [
        { text: `${first![2]} is here.`, source: first![1] },
        ...Array(6).fill(filler),
        { text: `${last![2]} is here.`, source: last![1] },
      ],
      command: null,
    };
  }
  const tradeId = /Offer (visitor-offer-\d+) to you/u.exec(prompt)?.[1];
  if (asked.includes("take my offer") && tradeId !== undefined)
    return act("A fair trade.", {
      type: "trade.accept",
      tradeId,
      receiveObjectId: "wick.can-bettany",
    });
  return { reply: [{ text: "And to you." }], command: null };
}

it("does what a guest asks by a grower's own rules, and answers plainly when it cannot", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-asks-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  let prompt = "";
  const model = await growersModel((asked, turn) => {
    prompt = turn;
    return answer(asked, turn);
  }, onTestFinished);
  const workerScript = bundleLocalWorker(directory);
  const on = database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const games = path.join(directory, "games");
    const sql = async (text: string): Promise<string> =>
      (await database.psqlQuery(fixture.tools, fixture.environment, text)).trim();
    await serving(
      fixture,
      workerScript,
      wickerfold,
      games,
      model.origin,
    )("provision", async (world, call) => {
      const { tenantId, worldId } = world.scope;
      const asker = (await call("play_join")).value;
      const talk = async (text: string, token = asker.token) =>
        (await call("talk", { token, personId: "wick.bettany", text })).value;

      const recorded = (summary: string) =>
        sql(
          `SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt' AND summary=$$${summary}$$`,
        );
      // She knows that what a guest and she say is said aloud.
      expect((await talk("Who can hear us?")).outcome.reply.text).toBe("Anyone near us.");
      expect(await recorded("Model answered")).toBe("1");
      expect(prompt).toContain("- wick.bettany: Bettany Crake (");
      expect(prompt).toContain(
        "Plot wick.plot-bettany (Bettany's quickcress plot on Lantern Lane). You hold it.",
      );
      expect(prompt).toContain("Crop Bettany's quickcress plot (wick.crop-bettany)");
      expect(prompt).toContain(
        "When asking for or giving permission, say what you want to do or will allow, without naming commands or fields.",
      );

      // She does what she may, and declines by the world's rules what is not hers to do.
      const watered = await talk("Please water your plot.");
      expect(watered.outcome).toMatchObject({
        reply: { text: "Gladly." },
        act: { status: "done" },
      });
      const declined = await talk("Please water Dellis's plot.");
      expect(prompt).toContain("You last watered the crop.");
      expect(declined.outcome).toMatchObject({
        reply: { text: "I can't do that." },
        act: { status: "declined" },
      });
      // What else she would have said was never heard, so it is not what she is asked about.
      expect(declined.outcome.reply.sources).toBeUndefined();
      expect((await talk("How do you know?")).outcome.reply).toEqual({
        speaker: { id: "wick.bettany", name: "Bettany Crake", proper: true, kind: "inhabitant" },
        text: "And to you.",
      });
      // Of more than fits aloud she says the first sentences, and answers for those alone.
      const long = (await talk("Tell me all.")).outcome.reply;
      expect(long.sources).toEqual([
        {
          claim: expect.stringMatching(/ is here\.$/u),
          words: "I can see it now",
          how: { way: "saw" },
        },
      ]);
      expect(long.text.startsWith(`${long.sources[0].claim} I can see it now.`)).toBe(true);
      expect(long.text.endsWith("so it goes.")).toBe(true);
      expect(
        await sql(`SELECT string_agg(coalesce(spoken_sentences::text, '-'), ' ' ORDER BY created_at)
          FROM clockgrove.conversation_turn_fibers`),
      ).toBe("1 1 0 1 6");
      expect((await talk("How do you know?")).outcome.reply).toMatchObject({
        text: `${long.sources[0].claim.slice(0, -1)}: I can see it now.`,
        sources: long.sources,
      });
      const commons = async (args: object) =>
        (await call("action", { token: asker.token, ...args })).value.outcome;
      expect(await commons({ kind: "plot-claim", plotId: STILE })).toMatchObject({
        status: "committed",
      });
      const offer = { give: "water", giveQuantity: 1, want: "water", wantQuantity: 2 };
      expect(await commons({ kind: "trade-offer", to: "wick.bettany", ...offer })).toMatchObject({
        status: "committed",
      });
      const held = async () => (await call("plot", { token: asker.token })).value;
      expect(await held()).toMatchObject({ plot: { water: 10 }, offers: [{}] });
      expect((await talk("Will you take my offer?")).outcome).toMatchObject({
        reply: { text: "A fair trade." },
        act: { status: "done" },
      });
      expect(await held()).toMatchObject({ plot: { water: 11 }, offers: [] });

      const muted = (await call("play_join")).value;
      // The world's moderation holds a guest's words in a talk as anywhere, never the resident's.
      await sql(
        `INSERT INTO clockgrove.visitor_moderation_settings VALUES ('${tenantId}','${worldId}','{}')`,
      );
      expect((await talk(HELLO, muted.token)).outcome.status).toBe("committed");
      expect(
        await sql(`WITH muted AS (INSERT INTO clockgrove.visitor_moderator_actions
            SELECT tenant_id,world_id,review_id,last_id+1,'operator',speaker,'mute'
            FROM clockgrove.visitor_reviews JOIN clockgrove.visitor_moderation_settings
            USING (tenant_id,world_id) RETURNING 1) SELECT count(*) FROM muted`),
      ).toBe("1");
      const silenced = (await talk(HELLO, muted.token)).outcome;
      expect(silenced.status).toBe("refused");
      expect(silenced.reply).toBeUndefined();

      // An operator mutes her: the guest is told, and nothing is said in her name.
      const mute = (on: boolean) =>
        sql(`INSERT INTO clockgrove.actor_mutes VALUES ('${tenantId}','${worldId}',
            '${world.scope.timelineId}','wick.bettany','',${on},
            (SELECT principal_id FROM clockgrove.world_memberships WHERE principal_id LIKE 'guest:%' LIMIT 1),
            1,now())
          ON CONFLICT (tenant_id,world_id,timeline_id,actor_id,session_id) DO UPDATE SET muted=${on}`);
      const answers = () =>
        sql(`SELECT count(*) FROM clockgrove.events WHERE event_type='VisitorSpeech'
          AND payload->>'speakerActorId'='wick.bettany'`);
      const conversation = (state: string) =>
        sql(`UPDATE clockgrove.conversation_sessions SET state='${state}'
          WHERE actor_id='wick.bettany'`);
      await mute(true);
      const before = await answers();
      // Her mute holds too when the turn is refused for another cause before the mute is read.
      for (const state of ["active", "archived"]) {
        await conversation(state);
        expect((await talk(HELLO)).outcome).toMatchObject({
          status: "committed",
          reply: null,
          code: "conversation_muted",
        });
      }
      await conversation("active");
      expect(await answers()).toBe(before);
      await mute(false);

      expect((await talk("An impossible answer")).outcome.reply).toEqual(plainly.reply);
      expect(await recorded("Author's line (answer not allowed)")).toBe("1");

      // Past the owner's budget she gives her author's plain line, aloud, and asks no model.
      const budget = {
        scope: "world",
        category: "model_call",
        quantity: "calls",
        period: "total",
        limit: 0,
      };
      const set = await poster(world.origin)(
        "/v1/runtime/usage/budget",
        { version: 1, ...world.scope, budget },
        world.owner.credential,
      );
      expect(set.status).toBe(200);
      const spent = model.turns;
      const refused = await talk(HELLO);
      expect(refused.outcome).toEqual(plainly);
      expect(model.turns).toBe(spent);
      expect(await recorded("Author's line (budget spent)")).toBe("1");
    });
  });

  // With models off she answers the same way.
  const off = database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const games = path.join(directory, "off");
    await serving(
      fixture,
      workerScript,
      wickerfold,
      games,
    )("provision", async (_world, call) => {
      const { token } = (await call("play_join")).value;
      const talk = { token, personId: "wick.bettany", text: HELLO };
      expect((await call("talk", talk)).value.outcome).toEqual(plainly);
      expect(
        (
          await database.psqlQuery(
            fixture.tools,
            fixture.environment,
            "SELECT summary FROM clockgrove.run_steps WHERE kind='model_attempt'",
          )
        ).trim(),
      ).toBe("Author's line (models off)");
      // Asked how she knows, and asked again, the line she answers for is still her author's.
      for (const text of ["How do you know?", "But how do you know that?"])
        expect((await call("talk", { ...talk, text })).value.outcome.reply).toEqual({
          ...plainly.reply,
          text: "I've always known it.",
        });
    });
  });
  await Promise.all([on, off]);
});
