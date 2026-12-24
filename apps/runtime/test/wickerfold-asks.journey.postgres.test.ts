// test-tier: 0
// test-seconds: 40
// test-claim: A Wickerfold grower a guest asks waters her plot, accepts its trade and declines what her
//  world refuses her; a muted guest is refused; past the owner's budget or with models off she says
//  her author's plain line, and the guest is told no cause.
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

const act = (reply: string, input: object) => ({
  reply,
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
  if (asked.includes("water your plot")) return act("Gladly.", water("bettany"));
  if (asked.includes("water Dellis's plot")) return act("At once.", water("dellis"));
  const tradeId = /Offer (visitor-offer-\d+) to you/u.exec(prompt)?.[1];
  if (asked.includes("take my offer") && tradeId !== undefined)
    return act("A fair trade.", {
      type: "trade.accept",
      tradeId,
      receiveObjectId: "wick.can-bettany",
    });
  return { reply: "And to you.", command: null };
}

it("does what a guest asks by a grower's own rules, and answers plainly when it cannot", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-asks-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const model = await growersModel(answer, onTestFinished);
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const games = path.join(directory, "games");
    const sql = async (text: string): Promise<string> =>
      (await database.psqlQuery(fixture.tools, fixture.environment, text)).trim();
    const answered = await serving(
      fixture,
      workerScript,
      wickerfold,
      games,
      model.origin,
    )("provision", async (world, call) => {
      const { tenantId, worldId } = world.scope;
      const asker = (await call("shared_join")).value;
      const talk = async (text: string, token = asker.token) =>
        (await call("shared_talk", { token, personId: "wick.bettany", text })).value;

      // She does what she may, and declines by the world's rules what is not hers to do.
      const watered = await talk("Please water your plot.");
      expect(watered.outcome).toMatchObject({
        reply: { text: "Gladly." },
        act: { status: "done" },
      });
      const declined = await talk("Please water Dellis's plot.");
      expect(declined.outcome).toMatchObject({
        reply: { text: "I can't do that." },
        act: { status: "declined" },
      });
      const commons = async (args: object) =>
        (await call("shared_commons", { token: asker.token, ...args })).value.outcome;
      expect(await commons({ kind: "plot-claim", plotId: STILE })).toMatchObject({
        status: "committed",
      });
      const offer = { give: "water", giveQuantity: 1, want: "water", wantQuantity: 2 };
      expect(await commons({ kind: "trade-offer", to: "wick.bettany", ...offer })).toMatchObject({
        status: "committed",
      });
      const held = async () => (await call("shared_plot", { token: asker.token })).value;
      expect(await held()).toMatchObject({ plot: { water: 10 }, offers: [{}] });
      expect((await talk("Will you take my offer?")).outcome).toMatchObject({
        reply: { text: "A fair trade." },
        act: { status: "done" },
      });
      expect(await held()).toMatchObject({ plot: { water: 11 }, offers: [] });

      const muted = (await call("shared_join")).value;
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

      // Past the owner's budget she gives her author's plain line, aloud, and asks no model.
      const limit = async (value: number | null) => {
        const budget = {
          scope: "world",
          category: "model_call",
          quantity: "calls",
          period: "total",
          limit: value,
        };
        const set = { version: 1, ...world.scope, budget };
        const response = await poster(world.origin)(
          "/v1/runtime/usage/budget",
          set,
          world.owner.credential,
        );
        expect([response.status, await response.json()]).toEqual([200, expect.anything()]);
      };
      await limit(0);
      const spent = model.turns;
      const refused = await talk(HELLO);
      const plain = {
        status: "committed",
        talkId: expect.any(String),
        text: `You said: ${HELLO}`,
        reply: { speaker: { id: "wick.bettany", name: "Bettany Crake" }, text: PLAIN },
        disclosure: expect.any(String),
      };
      expect(refused.outcome).toEqual(plain);
      expect(model.turns).toBe(spent);
      await limit(null);
      return { token: asker.token as string, plain };
    });

    // With models off the same resident answers the same way.
    await serving(
      fixture,
      workerScript,
      wickerfold,
      games,
    )("resume", async (_world, call) => {
      const talk = { token: answered.token, personId: "wick.bettany", text: HELLO };
      const { outcome } = (await call("shared_talk", talk)).value;
      expect(outcome).toEqual(answered.plain);
    });
  });
});
