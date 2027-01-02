// test-tier: 1
// test-seconds: 15
// test-claim: A sealed round waits for days with nobody there and does nothing meanwhile, outlives a restart and the idle limit of its world, reminds whoever still owes orders, settles at its own deadline, and leaves a history that replays to the same state.
//  An undo asks the same people before and after orders arrive. Rewinds across edits never restore old orders.
//  Once it has settled, taking back the orders that closed it asks whoever else had given some, and names nobody who only gave orders in secret, not even as the one who asks.
// test-reason: The place's alarm, its storage across a restart and the database's expiry of idle worlds are what keep a round.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { roundsGame } from "./rounds-game.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const DAY = 86_400_000;

it("keeps a round for days across a restart, and settles it at its deadline", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "sealed-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const games = [
    {
      ...roundsGame("beacon.lamp", { deadlineMs: 20 * DAY, remindMs: 18 * DAY }),
      players: { min: 2, max: 2 },
    },
  ];
  const source = await lighthouseSource((policy) => ({ ...policy, games }));
  const path = "policies/clock.json";
  const clock = decodeResource(source.resources[path]!, path) as object;
  source.resources[path] = encodeResource({ ...clock, time: "play" });
  source.manifest.policies.find((one: { path: string }) => one.path === path).sha256 =
    await sha256Hex(source.resources[path]);
  await writePack(directory, source);

  await runNativeWorldOwnerJourney(directory, async (town) => {
    const world = await startPrivateWorld(town, true);
    const { worldId } = world.scope;
    const committed = async (type: string, payload: object, credential?: string) => {
      const { body } = await world.command(type, payload, credential);
      expect(JSON.stringify(body)).toContain('["string","committed"]');
    };
    await committed("visitor.join", {}, PERSON);
    await committed("visitor.join", {});
    const orders = [{ type: "visitor.move", payload: { exit: "north" } }];
    const action = { kind: "game-orders", gameId: "game-1", round: 1, orders };
    await committed("visitor.commons", { action }, PERSON);
    const games = async () => {
      const { body } = await world.post("visitors/games", {}, PERSON);
      return (body as any).playing[0];
    };
    const events = () =>
      town.sql(`SELECT count(*) FROM clockgrove.events WHERE world_id = '${worldId}'`);
    const news = () =>
      town.sql(`SELECT string_agg(payload #>> '{fact,news}', ',' ORDER BY partition_sequence)
        FROM clockgrove.events WHERE world_id = '${worldId}' AND payload #>> '{fact,news}' IS NOT NULL`);
    /** The world as if its last act were \`days\` ago, when the cron next looks for idle ones. */
    const swept = async (days: number) => {
      await town.sql(`SET session_replication_role = replica;
        UPDATE clockgrove_birth.kept_worlds SET guest = true, played_at = now() - interval '${days} days';
        UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '${days} days'
         WHERE world_id = '${worldId}'`);
      return town.sql("SELECT clockgrove.expire_idle_worlds(10)");
    };
    const before = await events();
    expect(await news()).toBe("opened");
    await town.clock.advance(9 * DAY);
    await town.stop();
    await town.start();
    // The harness moves alarms by an object's id alone; a read by its name starts the place first.
    expect(await games()).toMatchObject({ turn: { round: 1, done: true } });
    await town.clock.advance(8 * DAY);
    // Seventeen days on, the round is open and nothing was written for it.
    expect(await events()).toBe(before);
    expect(await swept(17)).toBe("0");
    expect(await games()).toMatchObject({ turn: { round: 1, of: 2, done: true } });

    await town.clock.advance(DAY + 60_000);
    await expect.poll(news, { timeout: 30_000 }).toBe("opened,reminder");
    await town.clock.advance(2 * DAY);
    await expect.poll(news, { timeout: 30_000 }).toBe("opened,reminder,opened");
    expect(await games()).toMatchObject({
      turn: { round: 2, done: false },
      lastRound: { private: true, round: 1, closed: "time", outcomes: [{ result: "done" }] },
    });
    const replay = await expectHistoryReplayInert({ ...town, scope: world.scope });
    expect(replay.eventsApplied).toBeGreaterThan(0);

    // The world's object, moved by its id too, starts again by its name.
    await town.stop();
    await town.start();
    // Even before orders arrive the other seat must agree.
    const say = (credential?: string) => committed("visitor.say", { text: "Ready?" }, credential);
    const order = (credential?: string, round = 2) =>
      committed("visitor.commons", { action: { ...action, round } }, credential);
    const undo = async (action: object, credential?: string, status?: number) => {
      const { body } = await world.command("visitor.commons", { action }, credential, status);
      return JSON.stringify(body);
    };
    const asked = async () => {
      const answer = await undo({ kind: "undo" }, PERSON, 409);
      expect(answer).toContain("agreement-needed");
      return {
        named: /"waiting",(\["array",.*?\]\])/u.exec(answer)?.[1],
        undoId: /"undoId",\["string","([^"]+)"/u.exec(answer)?.[1],
      };
    };
    await say(PERSON);
    const beforeOrder = await asked();
    expect(beforeOrder.named).toBe('["array",[]]');
    const prompt = async () => ((await world.post("visitors/state")).body as any).undo;
    expect(await prompt()).toEqual({ undoId: beforeOrder.undoId, needsYou: true });
    await order();
    expect(await asked()).toEqual(beforeOrder);
    expect(await prompt()).toEqual({ undoId: beforeOrder.undoId, needsYou: true });
    await say();
    expect((await asked()).named).toContain("persona-");
    // PERSON closes the round. Its settling did the owner's orders too, so the owner has to agree.
    await order(PERSON);
    await expect.poll(news, { timeout: 30_000 }).toBe("opened,reminder,opened,opened");
    const { named, undoId } = await asked();
    expect(named).toBe('["array",[]]');
    expect(await undo({ kind: "undo-agree", undoId })).toContain('"undone"');
    expect(await games()).toMatchObject({ turn: { round: 2, of: 2, done: false } });
    // With delivery suspended, a withdrawal must settle the early close before answering.
    const control = { scope: world.scope, wallTime: "", commandLimit: 4 };
    expect(
      await town.request("/autonomous/configure", { ...control, schedule: false }),
    ).toMatchObject({ status: 200 });
    await order(PERSON);
    const pending = await news();
    const withdrawal = await undo(
      { kind: "game-withdraw", gameId: "game-1", round: 2 },
      PERSON,
      409,
    );
    expect(await news()).toBe(`${pending},opened`);
    expect(withdrawal).not.toContain("is being settled");
    expect(
      await town.request("/autonomous/configure", { ...control, schedule: true }),
    ).toMatchObject({ status: 200 });
    await expect.poll(async () => (await games()).turn.round, { timeout: 30_000 }).toBe(3);
    // PERSON alone has given orders and asks for them back: whoever agrees learns of it, and not from whom.
    const asker = await town.sql(`SELECT DISTINCT persona_id FROM clockgrove.world_memberships
      WHERE world_id = '${worldId}' AND principal_id = 'principal-outsider'`);
    expect(asker).toMatch(/^persona-\S+$/u);
    await order(PERSON, 3);
    await say();
    const secret = await asked();
    expect(secret.named).toContain("persona-");
    const { undo: question } = (await world.post("visitors/state")).body as any;
    expect(question).toEqual({ undoId: secret.undoId, needsYou: true });
    const back = await undo({ kind: "undo-agree", undoId: secret.undoId });
    const players = [...back.matchAll(/"players",(\["array",.*?\]\])/gu)].map(([, named]) => named);
    expect(players).toHaveLength(2);
    expect(players.join()).toContain("persona-");
    expect(players.join()).not.toContain(asker);
    expect(await games()).toMatchObject({ turn: { round: 3, done: false } });

    // Save between two versions. Neither undoing the replacement nor returning
    // through that undo can resurrect the first order.
    await order(PERSON, 3);
    await committed("visitor.commons", { action: { kind: "undo-save" } }, PERSON);
    await committed("visitor.commons", { action: { ...action, round: 3, orders: [] } }, PERSON);
    expect((await games()).turn.yours.orders).toEqual([]);
    expect(
      await town.sql(`SELECT count(*) FROM clockgrove.undo_points
      WHERE world_id = '${worldId}' AND pending_round IS NOT NULL AND NOT entry`),
    ).toBe("1");
    const replacement = await asked();
    const restored = await undo({ kind: "undo-agree", undoId: replacement.undoId });
    expect(restored).not.toContain("discarded");
    expect(restored.match(/"players",\["array",\[\]\]/gu)).toHaveLength(2);
    expect(
      await town.sql(`SELECT payload #>> '{fact,acts}' FROM clockgrove.events
      WHERE world_id = '${worldId}' AND payload #>> '{fact,action}' = 'undone'
      ORDER BY partition_sequence DESC LIMIT 1`),
    ).toBe("0");
    const emptySeat = async () => {
      const { turn } = await games();
      expect(turn).toMatchObject({ round: 3, done: false });
      expect(turn).not.toHaveProperty("yours");
    };
    await emptySeat();
    const returning = await undo({ kind: "undo-return" }, PERSON, 409);
    expect(returning).toContain("agreement-needed");
    const saved = await prompt();
    expect(saved).toMatchObject({ saved: true, needsYou: true });
    expect(await undo({ kind: "undo-agree", undoId: saved.undoId })).toContain('"undone"');
    await emptySeat();
    await expectHistoryReplayInert({ ...town, scope: world.scope });

    // One departure leaves too few players. Nothing waits and the idle world goes.
    await committed(
      "visitor.commons",
      { action: { kind: "game-give-up", gameId: "game-1" } },
      PERSON,
    );
    expect(await swept(17)).toBe("1");
  });
}, 90_000);
