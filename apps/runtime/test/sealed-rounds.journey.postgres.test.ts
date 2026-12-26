// test-tier: 1
// test-seconds: 40
// test-claim: A sealed round waits for days with nobody there and does nothing meanwhile, outlives a restart and the idle limit of its world, reminds whoever still owes orders, settles at its own deadline, and leaves a history that replays to the same state.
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
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const DAY = 86_400_000;
const never = { is: "elapsed", ms: 9_000_000_000 };

it("keeps a round for days across a restart, and settles it at its deadline", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "sealed-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = await lighthouseSource((policy) => ({
    ...policy,
    games: [
      {
        id: "valleys",
        name: "Valleys",
        about: "One set of orders a day.",
        players: { min: 1, max: 2 },
        start: { on: "world" },
        turns: {
          acts: ["move"],
          pieces: ["beacon.lamp"],
          leaveOnExit: false,
          phases: [
            {
              id: "night",
              rule: "sealed",
              from: "everyone",
              orders: { most: 1, kinds: ["move"] },
              conflicts: "none",
              missing: "hold",
              lengthMs: 600_000,
              deadlineMs: 20 * DAY,
              remindMs: 18 * DAY,
              advance: false,
            },
          ],
        },
        endings: [
          { id: "late", name: "Late", how: "Wait.", says: "Late.", when: never, result: "neither" },
        ],
      },
    ],
  }));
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
    expect(await news()).toBe("opened,asked");
    await town.clock.advance(9 * DAY);
    await town.stop();
    await town.start();
    // The harness moves alarms by an object's id alone; a read by its name starts the place first.
    expect(await games()).toMatchObject({ turn: { round: 1, given: 1 } });
    await town.clock.advance(8 * DAY);
    // Seventeen days on, the round is open and nothing was written for it.
    expect(await events()).toBe(before);
    expect(await swept(17)).toBe("0");
    expect(await games()).toMatchObject({ turn: { round: 1, given: 1, of: 2, done: true } });

    await town.clock.advance(DAY + 60_000);
    await expect.poll(news, { timeout: 30_000 }).toBe("opened,asked,reminder");
    await town.clock.advance(2 * DAY);
    await expect.poll(news, { timeout: 30_000 }).toBe("opened,asked,reminder,opened");
    expect(await games()).toMatchObject({
      turn: { round: 2, given: 0, done: false },
      lastRound: { private: true, round: 1, closed: "time", outcomes: [{ result: "done" }] },
    });
    const replay = await expectHistoryReplayInert({ ...town, scope: world.scope });
    expect(replay.eventsApplied).toBeGreaterThan(0);

    // The world's object, moved by its id too, starts again by its name.
    await town.stop();
    await town.start();
    // The owner gives orders in secret, which hold off an undo of what was said before and are named to nobody.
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
    await order();
    expect(await asked()).toMatchObject({ named: '["array",[]]' });
    await say();
    expect((await asked()).named).toContain("persona-");
    // PERSON closes the round. Its settling did the owner's orders too, so the owner has to agree.
    await order(PERSON);
    await expect.poll(news, { timeout: 30_000 }).toBe("opened,asked,reminder,opened,opened");
    const { named, undoId } = await asked();
    expect(named).toBe('["array",[]]');
    expect(await undo({ kind: "undo-agree", undoId })).toContain('"undone"');
    expect(await games()).toMatchObject({ turn: { round: 2, given: 1, of: 2, done: false } });
    // Given again, it settles again.
    await order(PERSON);
    await expect.poll(async () => (await games()).turn.round, { timeout: 30_000 }).toBe(3);
    // PERSON alone has given orders and asks for them back: whoever agrees learns of it, and not from whom.
    const asker = await town.sql(`SELECT DISTINCT persona_id FROM clockgrove.world_memberships
      WHERE world_id = '${worldId}' AND principal_id = 'principal-outsider'`);
    expect(asker).toMatch(/^persona-\S+$/u);
    await order(PERSON, 3);
    await say();
    const secret = await asked();
    expect(secret.named).toContain("persona-");
    const { undo: question } = (await world.post("visitors/look")).body as any;
    expect(question).toEqual({ undoId: secret.undoId, needsYou: true });
    const back = await undo({ kind: "undo-agree", undoId: secret.undoId });
    const players = [...back.matchAll(/"players",(\["array",.*?\]\])/gu)].map(([, named]) => named);
    expect(players).toHaveLength(2);
    expect(players.join()).toContain("persona-");
    expect(players.join()).not.toContain(asker);
    expect(await games()).toMatchObject({ turn: { round: 3, given: 0 } });

    // Once its players have given the game up, nothing waits, and the idle world goes.
    for (const credential of [PERSON, undefined])
      await committed(
        "visitor.commons",
        { action: { kind: "game-give-up", gameId: "game-1" } },
        credential,
      );
    expect(await swept(17)).toBe("1");
  });
}, 90_000);
