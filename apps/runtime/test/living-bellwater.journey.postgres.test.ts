// test-tier: 1
// test-seconds: 47
// test-claim: Both walks win after a live swap and speakers recall only personal transfers. A missed act keeps the lantern and direction questions reach the hermit or show the goal.
// test-reason: Private guest actions, possessions and game settlement cross the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { undoing } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

it("wins Bellwater alone and with a companion who banks the bell", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-bellwater-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(import.meta.dirname, "../../../examples/world-packs/bellwater");
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const questions = ["what do I do now", "what should I do?", "What am I supposed to do?"];
    const spanish = "¿Qué hago ahora?";
    const shine = "Shine the lantern into the crack.";
    const serve = serving(fixture, worker, pack, join(work, "games"), undefined, {
      [shine]: { kind: "none" },
      [spanish]: { kind: "none", next: "guidance" },
      "What am I supposed to do?": { kind: "none", next: "guidance" },
    });
    await serve("provision", async (world, call) => {
      const { command } = undoing(world, call, truthOf(fixture));
      const replay = async (together: boolean) => {
        const start = await call("play_start");
        expect(start).toMatchObject({ error: false, value: { time: { moves: "play" } } });
        const { token, personaId } = start.value;
        const scope = await guestScope(world.origin, token);
        let friend = token;
        if (together) {
          const { invitation } = (await call("play_invite", { token })).value;
          expect(invitation).toBeTruthy();
          const joined = await call("play_join", { invitation });
          expect(joined.error).toBe(false);
          friend = joined.value.token;
          expect(friend).not.toBe(token);
        }
        const act = async (action: object, who = token, expectedText?: string) => {
          const reply = await call("play_act", { token: who, action });
          expect(
            reply,
            JSON.stringify([action, reply.value.outcome ?? reply.value.error]),
          ).toMatchObject({ error: false, value: { outcome: { status: "committed" } } });
          if (expectedText) expect(reply.value.outcome.text).toBe(expectedText);
          return reply.value.look;
        };
        const walk = async (...exits: string[]) => {
          for (const exit of exits) {
            const response = await poster(world.origin)(
              "/v1/runtime/visitors/state",
              { remember: false, version: 1, ...scope },
              token,
            );
            const { partitionRevision } = (
              (await response.json()) as { command: { partitionRevision: string } }
            ).command;
            await command(
              scope,
              { token, personaId },
              "visitor.move",
              { exit },
              "committed",
              undefined,
              { partitionRevision: BigInt(partitionRevision) },
            );
          }
        };
        const refused = async (exit: string, code = "state-condition") => {
          expect((await call("play_look", { token })).value.may.act).not.toContainEqual({
            kind: "go",
            exit,
          });
          const reply = await call("play_act", { token, action: { kind: "go", exit } });
          expect(reply.value.outcome, exit).toMatchObject({ status: "refused", code });
        };
        const take = (thingId: string, who = token) =>
          act({ kind: "carry", act: "pickup", thingId }, who);
        const deposit = (objectId: string, name: string, who = token) =>
          act(
            { kind: "put", objectId, containerId: "bellwater.hooks" },
            who,
            `You put the ${name} on the hooks.`,
          );
        const target = "bellwater.lantern";
        const bell = "bellwater.bell";
        const fork = "bellwater.fork";
        const hermit = "bellwater.hermit";
        const games = async () => (await call("play_games", { token: friend })).value;
        if (!together) await act({ kind: "talk", personId: hermit, text: "What do you need?" });
        await take(target);
        await walk("mouth");
        if (!together) {
          await refused("stairs");
          expect((await act({ kind: "listen" })).heard).toMatchObject([{ exit: "seep" }]);
        }
        await walk("seep");
        if (!together)
          expect((await act({ kind: "listen" })).heard).toMatchObject([{ exit: "choir" }]);
        await walk("choir");
        const transfers = await truthOf(fixture)(
          `SELECT string_agg(concat_ws(' ', simulation_time, event_type, clockgrove.order_told_field(payload,'objectId'), clockgrove.order_told_field(payload,'spaceId')), ',' ORDER BY simulation_time,event_type) FROM clockgrove.events WHERE world_id='${scope.worldId}' AND event_type IN ('resident.took','resident.dropped')`,
        );
        expect(transfers).toEqual(
          [
            "10000 resident.took bellwater.key bellwater.base",
            "70000 resident.took bellwater.pin bellwater.roost",
            "90000 resident.dropped bellwater.pin bellwater.gallery",
            "90000 resident.took bellwater.bell bellwater.gallery",
            "150000 resident.dropped bellwater.bell bellwater.choir",
            "190000 resident.dropped bellwater.key bellwater.base",
          ].join(","),
        );
        const ask = async (personId: string, text: string) => {
          const reply = await call("play_act", { token, action: { kind: "talk", personId, text } });
          expect(reply.value.outcome, JSON.stringify(reply.value.outcome)).toMatchObject({
            status: "committed",
            reply: { speaker: { id: personId } },
          });
          return reply.value.outcome.reply;
        };
        await take(fork);
        await take(bell);
        await walk("seep", "mouth", "hut");
        if (!together) {
          const tinker = "bellwater.tinker";
          const reply = await ask(tinker, "Where did you find the tide bell?");
          expect(reply).toMatchObject({
            text: expect.stringContaining(
              "I found the tide bell in the Casting gallery. (I saw it)",
            ),
          });
          expect(reply.text).toContain("I left the tide bell in the Choir of cups. (I saw it)");
          expect(reply.sources).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                claim: "I found the tide bell in the Casting gallery.",
                how: { way: "saw" },
              }),
              expect.objectContaining({
                claim: "I left the tide bell in the Choir of cups.",
                how: { way: "saw" },
              }),
            ]),
          );
          expect((await ask(tinker, "Where did you leave the pin?")).text).toContain(
            "I left the pin in the Casting gallery.",
          );
        }
        await act({ kind: "carry", act: "give", thingId: fork, toId: hermit });
        if (!together) {
          expect((await ask(hermit, "Where did you receive the tuning fork?")).text).toContain(
            "I received the tuning fork in the Sounding hut.",
          );
          expect((await ask(hermit, "Where did you find the tide bell?")).text).not.toContain(
            "Casting gallery",
          );
        }
        if (together) {
          await act({ kind: "carry", act: "drop", thingId: bell });
          await take(bell, friend);
        } else {
          await take("bellwater.key");
          await walk("mouth", "stairs", "ledge", "gallery", "roost", "gallery");
          await refused("span", "too-heavy-for-way");
          await walk("ledge", "stairs", "mouth", "hut");
        }
        await deposit(bell, "tide bell", friend);
        const one = { score: 1 };
        expect(await games()).toMatchObject({
          playing: [{ players: together ? [one, one] : [one] }],
          ended: [],
        });
        if (together) await take("bellwater.key");
        await walk("mouth", "stairs", "ledge", "gallery", "span");
        if (!together) await refused("kiln");
        await act({ kind: "light", target });
        await walk("kiln");
        if (!together) {
          await act({ kind: "extinguish", target });
          await refused("well", "too-dark");
          await act({ kind: "light", target });
        }
        await walk("well");
        if (!together) await refused("vault");
        const guidance = async () =>
          (await call("play_act", { token, words: "what do I do now" })).value.outcome.reason;
        if (!together) {
          const before = await guidance();
          expect(before).toContain("use a tool");
          expect(before).not.toMatch(/open wax latch|with lantern/u);
        }
        await act({ kind: "use", toolId: target, targetId: "bellwater.latch", use: "open" });
        if (!together) expect(await guidance()).not.toMatch(/open wax latch|use a tool/u);
        const vault = await act({ kind: "go", exit: "vault" });
        if (!together)
          expect(vault.things).toEqual(
            expect.arrayContaining(
              ["pearl stone", "chalk stone"].map((name) => expect.objectContaining({ name })),
            ),
          );
        if (!together) {
          // “Take the stone” still cannot select either of the two candidates.
          const ambiguous = await call("play_act", {
            token,
            action: { kind: "carry", act: "pickup", thingId: "stone" },
          });
          expect(ambiguous.value.outcome).toMatchObject({
            status: "refused",
            code: "unavailable",
          });
        }
        await take("bellwater.stone");
        await walk("well", "kiln", "span", "gallery", "ledge", "stairs", "mouth", "hut");
        expect((await games()).ended).toEqual([]);
        await deposit("bellwater.stone", "pearl stone");
        const win = { result: "win", score: 2 };
        expect((await games()).ended).toMatchObject([
          { ending: "home", players: together ? [win, win] : [win] },
        ]);
      };
      await Promise.all([replay(false), replay(true)]);
      const { token } = (await call("play_start")).value;
      const play = async (input: object) => (await call("play_act", { token, ...input })).value;
      const lantern = "bellwater.lantern";
      const taken = await play({ action: { kind: "carry", act: "pickup", thingId: lantern } });
      expect(taken.outcome.status).toBe("committed");
      const none = await play({ words: shine });
      expect(none.outcome).toMatchObject({ status: "refused", code: "no-effect" });
      expect(none.look.things).toEqual(taken.look.things);
      expect(none.outcome.reason).not.toMatch(/brace the way|as your own/u);
      // The tinker leaves on his round, leaving only the hermit to ask.
      expect((await play({ action: { kind: "go", exit: "mouth" } })).outcome.status).toBe(
        "committed",
      );
      const alone = await play({ words: "what do I do now" });
      expect(alone.outcome.reason).toMatch(
        /^Bellwater: Bring the tide bell and pearl stone home\. Put each on the hooks for one point\. You could /u,
      );
      expect((await play({ words: spanish })).outcome.reason).toBe(alone.outcome.reason);
      expect(alone.outcome.reason).not.toMatch(/brace the way|as your own|hint/iu);
      expect((await play({ action: { kind: "go", exit: "hut" } })).outcome.status).toBe(
        "committed",
      );
      for (const words of questions) {
        const { outcome } = await play({ words });
        expect(outcome).toMatchObject({
          status: "committed",
          reply: { speaker: { id: "bellwater.hermit" } },
        });
      }
      expect(
        await truthOf(fixture)(
          `SELECT string_agg(payload->>'text', ',' ORDER BY payload->>'text') FROM clockgrove.events WHERE event_type='VisitorSpeech' AND payload->>'text' IN ('what do I do now','what should I do?')`,
        ),
      ).toBe("what do I do now,what should I do?");
      expect(
        await truthOf(fixture)(
          `SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='visitor-words'`,
        ),
      ).toBe("3");
    });
  });
});
