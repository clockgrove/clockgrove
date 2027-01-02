// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: Each player gets the author's opening before the first look in each world and again only on recap. Their identity and game goals return with them.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { packWith } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";

const opening =
  "Tallowmere is a lamp-lit market town its residents run themselves. Talk in the square, build on the open lots beyond the yard, and vote on how the town keeps its hours.";

it("opens Tallowmere once per player and world and keeps the words in recap", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "living-opening-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const pack = await packWith(join(import.meta.dirname, "../../../worlds/tallowmere"), work, {
      visitors: (policy) => {
        policy.title = "Tallowmere";
        const race = {
          name: "Town race",
          about: "Find the finish before the others.",
          players: { min: 1, max: 2 },
          endings: [
            {
              id: "found",
              name: "Tea",
              how: "Reach the tea house.",
              says: "Race over.",
              when: { is: "player-in", space: "tallowmere.tea-house" },
              result: "win",
              others: "loss",
            },
          ],
        };
        policy.games = [
          { ...race, id: "race", start: { on: "world" } },
          { ...race, id: "extra", name: "Extra race", start: { on: "players" } },
        ];
      },
      clock: (clock) => {
        clock.time = "play";
      },
    });
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (_world, call) => {
      async function play(name: string, args = {}) {
        const reply = await call(name, args);
        expect(reply.error, reply.value.error).toBe(false);
        return reply.value;
      }
      function first(answer: Record<string, unknown>) {
        expect(answer.title).toBe("Tallowmere");
        expect(answer.howTo).toMatch(/^Find the finish before the others\./u);
        expect(answer.opening).toBe(opening);
        expect(answer.look).toBeDefined();
        expect(Object.keys(answer).indexOf("opening")).toBeLessThan(
          Object.keys(answer).indexOf("look"),
        );
      }
      const goal = {
        id: "game-1",
        game: { id: "race", name: "Town race", about: "Find the finish before the others." },
        endsWhen: [
          {
            by: "goal",
            who: "any",
            how: "The game ends when a player reaches a place.",
            result: "win",
            others: "loss",
          },
        ],
      };
      const town = await play("play_join");
      first(town);
      const home = await play("play_start", { token: town.token, time: "play", name: "Robin" });
      first(home);
      expect(home.worldNamePurpose).toBe("Use these three words to find this private world again.");
      expect(home.goals).toEqual([goal]);
      expect(home.look.you).toEqual({ id: home.personaId, name: "Robin", kind: "visitor" });
      expect(home.time.moves).toBe("play");
      const host = { token: home.token };
      expect(await play("play_look", host)).not.toHaveProperty("opening");
      const friend = await play("play_join", { invitation: home.invitation, name: "Ash" });
      first(friend);
      expect(friend.worldName).toBe(home.worldName);
      expect(friend.worldNamePurpose).toBe(home.worldNamePurpose);
      expect(friend.personaId).not.toBe(home.personaId);
      for (const [player, name] of [
        [home, "Robin"],
        [friend, "Ash"],
      ] as const) {
        const { look } = await play("play_look", { token: player.token });
        expect(look.you).toEqual({ id: player.personaId, name, kind: "visitor" });
      }
      for (const { token } of [town, home, friend]) {
        const back = await play("play_join", { token });
        expect(back.title).toBe("Tallowmere");
        expect(back).not.toHaveProperty("opening");
        expect(back.goals).toEqual([goal]);
        expect((await play("play_recap", { token })).opening).toBe(opening);
      }
      const extra = await play("play_act", {
        ...host,
        action: { kind: "game-start", game: "extra" },
      });
      expect(extra.goals).toEqual([
        goal,
        { ...goal, id: "game-2", game: { ...goal.game, id: "extra", name: "Extra race" } },
      ]);
      expect((await play("play_join", { token: friend.token })).goals).toEqual([goal]);
      await play("play_leave", { token: town.token });
      expect(await play("play_join", { token: town.token })).not.toHaveProperty("opening");
      const { invitation } = await play("play_invite", { ...host, kind: "watch" });
      const watcher = await play("play_join", { invitation });
      expect(watcher.look).not.toHaveProperty("you");
      expect(watcher).not.toHaveProperty("goals");
      expect(watcher.as).toBe("watch");
      expect(watcher).not.toHaveProperty("opening");
      expect(await play("play_recap", { token: watcher.token })).not.toHaveProperty("opening");
    });
  });
});
