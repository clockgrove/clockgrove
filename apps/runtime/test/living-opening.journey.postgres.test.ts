// test-tier: 0
// test-seconds: 15
// test-claim: Each player gets the author's opening before the first look in each world and again only on recap.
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
        expect(answer.opening).toBe(opening);
        expect(answer.look).toBeDefined();
        expect(Object.keys(answer).indexOf("opening")).toBeLessThan(
          Object.keys(answer).indexOf("look"),
        );
      }
      const town = await play("play_join");
      first(town);
      const home = await play("play_start", { token: town.token, time: "play" });
      first(home);
      expect(home.time.moves).toBe("play");
      const host = { token: home.token };
      expect(await play("play_look", host)).not.toHaveProperty("opening");
      const friend = await play("play_join", { invitation: home.invitation });
      first(friend);
      expect(friend.personaId).not.toBe(home.personaId);
      for (const { token } of [town, home, friend]) {
        expect(await play("play_join", { token })).not.toHaveProperty("opening");
        expect((await play("play_recap", { token })).opening).toBe(opening);
      }
      await play("play_leave", { token: town.token });
      expect(await play("play_join", { token: town.token })).not.toHaveProperty("opening");
      const { invitation } = await play("play_invite", { ...host, kind: "watch" });
      const watcher = await play("play_join", { invitation });
      expect(watcher.as).toBe("watch");
      expect(watcher).not.toHaveProperty("opening");
      expect(await play("play_recap", { token: watcher.token })).not.toHaveProperty("opening");
    });
  });
});
