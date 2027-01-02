// test-tier: 1
// test-seconds: 63
// test-claim: The first read past a sealed deadline gives the same orders, leavings, reminders and next deadline as timely delivery.
// test-reason: Only the native owner has a real alarm, a warm place and the PostgreSQL journal.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, type TestContext } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { PERSON, privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { roundsGame } from "./rounds-game.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const objectId = "beacon.hammer";
const kinds = ["take", "drop"];
const deadlineMs = 120_000;
async function roundPack(onTestFinished: TestContext["onTestFinished"], cycle = false) {
  const directory = await mkdtemp(join(tmpdir(), "late-round-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const game = roundsGame(objectId, {
    deadlineMs,
    remindMs: deadlineMs / 2,
    orders: { most: 2, kinds },
  });
  const night = game.turns.phases[0]!;
  const phases = cycle
    ? [night]
    : [night, { ...night, id: "dawn" }, { ...night, id: "day", missing: "leave" }];
  const games = [
    { ...game, players: { min: 2, max: 2 }, turns: { ...game.turns, phases, acts: kinds } },
  ];
  const source = await lighthouseSource((policy) => ({ ...policy, games }));
  const path = "policies/clock.json";
  const clock = decodeResource(source.resources[path]!, path) as object;
  source.resources[path] = encodeResource({ ...clock, time: "play" });
  source.manifest.policies.find((one: { path: string }) => one.path === path).sha256 =
    await sha256Hex(source.resources[path]);
  await writePack(directory, source);

  return directory;
}

it("leaves a backlog of sealed wakes to recovery instead of serving a stale read", async ({
  onTestFinished,
}) => {
  const directory = await roundPack(onTestFinished, true);
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const world = await startPrivateWorld(town, true);
    await world.act("visitor.join", {}, PERSON);
    await world.act("visitor.join", {});
    const games = () => world.post("visitors/games", {}, PERSON);
    const deadline = Number(((await games()).body as any).playing[0].turn.deadline);
    // Twelve rounds with reminders exceed the owner's eight inline steps even
    // if native alarms run between admissions.
    const moved = await town.request("/test/clock", {
      offsetMs: deadline + 11 * deadlineMs + 10_000 - Date.now(),
      shiftMs: 0,
    });
    expect(moved.status).toBe(200);
    expect(await games()).toMatchObject({ status: 503, body: { error: "world_catching_up" } });
    const opened = () =>
      town.sql(`SELECT count(*) FROM clockgrove.events
      WHERE world_id='${world.scope.worldId}' AND payload #>> '{fact,news}' = 'opened'`);
    await expect.poll(opened).toBe("13");
    expect((await games()).body).toMatchObject({
      playing: [{ turn: { round: 13, deadline: String(deadline + 12 * deadlineMs) } }],
    });
  });
});

it("settles before the first read when the alarm misses both reminder and deadline", async ({
  onTestFinished,
}) => {
  const directory = await roundPack(onTestFinished);
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const results: unknown[] = [];
    for (const delivery of ["alarm", "games", "look", "perceptions"]) {
      if (results.length) await town.reset();
      const mine = await startPrivateWorld(town, true);
      const world = delivery === "games" ? await privateWorld(town, town.scope) : mine;
      await world.act("visitor.join", {}, PERSON);
      await world.act("visitor.join", {});
      const orders = ["pickup", "drop"].map((kind) => ({
        type: "visitor.mobility",
        payload: { action: { kind, objectId } },
      }));
      await world.act(
        "visitor.commons",
        { action: { kind: "game-orders", gameId: "game-1", round: 1, orders } },
        PERSON,
      );
      const read = async (credential?: string) => {
        const { body } = await world.post("visitors/games", {}, credential);
        return (body as any).playing[0];
      };
      const deadline = Number((await read(PERSON)).turn.deadline);
      const news = () =>
        town.sql(`SELECT string_agg(payload #>> '{fact,news}', ',' ORDER BY partition_sequence)
        FROM clockgrove.events WHERE world_id = '${world.scope.worldId}' AND payload #>> '{fact,news}' IS NOT NULL`);
      // Advance wall time only. Workerd still has the original platform alarm.
      const delay = async (until: number) => {
        const moved = await town.request("/test/clock", {
          offsetMs: until + 10_000 - Date.now(),
          shiftMs: 0,
        });
        expect(moved.status).toBe(200);
      };
      if (delivery === "alarm") {
        await town.clock.set(deadline - deadlineMs / 2);
        await expect.poll(news).toBe("opened,reminder");
        await town.clock.set(deadline);
        await expect.poll(news).toBe("opened,reminder,opened");
      } else {
        await delay(deadline);
        expect(await news()).toBe("opened");
        if (delivery === "perceptions") {
          // play_why asks for already consumed history. It must wake the round
          // without consuming the new closing notice or the player's report.
          const history = await world.post("visitors/state", { latest: 1 }, PERSON);
          expect(history.status).toBe(200);
          expect(await news()).toBe("opened,reminder,opened");
          const feed = await world.post("visitors/state", { consume: true }, PERSON);
          expect(feed.status).toBe(200);
          expect(feed.body).toMatchObject({
            news: {
              items: expect.arrayContaining([
                expect.objectContaining({ text: "Round 1 of Valleys closed: its time was up." }),
                expect.objectContaining({
                  private: true,
                  text: expect.stringContaining("Round 1 closed"),
                }),
              ]),
            },
          });
        }
        if (delivery === "look") {
          const look = await world.post("visitors/state", {}, PERSON);
          expect(look.status).toBe(200);
          expect(await news()).toBe("opened,reminder,opened");
        }
      }
      const first = await read(PERSON);
      expect(first).toMatchObject({
        turn: { round: 2, deadline: String(deadline + deadlineMs) },
        lastRound: {
          round: 1,
          closed: "time",
          participation: "ordered",
          outcomes: [
            { kind: "take", result: "done" },
            { kind: "drop", result: "done" },
          ],
        },
      });
      const other = await read();
      expect(other.lastRound).toMatchObject({ round: 1, participation: "missed" });
      expect(await news()).toBe("opened,reminder,opened");
      // The hammer was left for the other player, who can actually take it.
      await world.act("visitor.commons", {
        action: { kind: "game-orders", gameId: "game-1", round: 2, orders: orders.slice(0, 1) },
      });
      await world.act(
        "visitor.commons",
        { action: { kind: "game-orders", gameId: "game-1", round: 2, orders: [] } },
        PERSON,
      );
      const next = await read();
      expect(next.lastRound).toMatchObject({
        round: 2,
        closed: "everyone",
        outcomes: [{ kind: "take", result: "done" }],
      });
      // In the third phase a missed deadline takes the player out of the game.
      await world.act(
        "visitor.commons",
        {
          action: { kind: "game-orders", gameId: "game-1", round: 3, orders: [] },
        },
        PERSON,
      );
      const departures = () =>
        town.sql(`SELECT count(*) FROM clockgrove.events WHERE world_id='${world.scope.worldId}'
        AND payload #>> '{fact,action}' = 'game-give-up'`);
      const last = Number(next.turn.deadline);
      if (delivery === "alarm") {
        await town.clock.set(last);
        await expect.poll(departures).toBe("1");
      } else {
        await delay(last);
        expect(await departures()).toBe("0");
      }
      const ended = await world.post("visitors/games", {}, PERSON);
      expect(ended.body).toMatchObject({ playing: [] });
      expect(await departures()).toBe("1");
      results.push([first.lastRound, other.lastRound, next.lastRound]);
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    expect(results[3]).toEqual(results[0]);
  });
});
