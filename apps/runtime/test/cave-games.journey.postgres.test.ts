import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { bundleLocalWorker, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { call } from "./private-game-http.js";

it("isolates private caves and journals one signed-in winner of a shared treasure race across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cave-world-"));
  try {
    const workerScript = await bundleLocalWorker(directory);
    const store = join(directory, "state");
    const pack = join(import.meta.dirname, "../../../examples/world-packs/bellwater");
    async function install(
      caveMode: "private" | "shared",
      play: (world: LocalWorldReady) => Promise<void>,
    ) {
      const stop = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<LocalWorldReady>();
      const running = runLocalWorld(
        {
          pack,
          caveMode,
          workerScript,
          privateGameDirectory: store,
          port: 0,
          sessionMs: 5 * 60_000, // Same local session as private-game-http.ts.
        },
        ready.resolve,
        stop.promise,
        "",
      );
      try {
        await play(
          await Promise.race([
            ready.promise,
            running.then(() => {
              throw new Error("Stopped before ready");
            }),
          ]),
        );
      } finally {
        stop.resolve();
        await running;
      }
    }
    let guest: string;
    await install("private", async ({ origin }) => {
      const start = await call(origin, "/cave", undefined, {});
      guest = start.token;
      expect(start.narrator).toEqual({
        defaultId: "documentary",
        voices: [
          {
            id: "documentary",
            style:
              "Formal British documentary commentary. Keep a measured pace and a dry wit. Let understatement do the work.",
          },
          { id: "plain", style: "Use short, direct sentences and everyday words." },
        ],
      });
      expect(start.view).not.toHaveProperty("narrator");
      const other = await call(origin, "/cave", undefined, {});
      await call(origin, "/cave/act", guest, { command: "take lantern" });
      expect((await call(origin, "/cave", guest)).view.inventory).toEqual(["lantern"]);
      expect((await call(origin, "/cave", other.token)).view.inventory).toEqual([]);
      expect(
        (await call(origin, "/cave/act", other.token, { command: "take lantern" })).result.ok,
      ).toBe(true);
    });
    let winner = "";
    await install("shared", async ({ origin, owner, player }) => {
      await call(origin, "/cave", undefined, {}, 401);
      await call(origin, "/cave", guest, {}, 401);
      await call(origin, "/cave/journal", owner.credential, undefined, 404);
      const people = [owner.credential, player.credential];
      for (const token of people) {
        await call(origin, "/cave", token, {});
        for (const command of ["go mouth", "go seep", "go choir"])
          expect((await call(origin, "/cave/act", token, { command })).result.ok).toBe(true);
      }
      await call(
        origin,
        "/cave/act",
        player.credential,
        { command: "take tide bell", actor: "principal-runtime" },
        400,
      );
      const race = await Promise.all(
        people.map((token) => call(origin, "/cave/act", token, { command: "take tide bell" })),
      );
      expect(race.map((r) => r.result.ok).sort()).toEqual([false, true]);
      winner = race[0].result.ok ? "principal-runtime" : "principal-player";
    });
    await install("shared", async ({ origin, player }) => {
      const { view } = await call(origin, "/cave", player.credential);
      expect(view.place).toBe("bellwater.choir");
      expect(view.inventory).toEqual(winner === "principal-player" ? ["tide bell"] : []);
    });
    const [scope] = await readdir(store);
    if (!scope) throw new Error("missing cave installation");
    using db = new DatabaseSync(join(store, scope, "caves.sqlite"), { readOnly: true });
    const row = db.prepare("SELECT journal FROM caves WHERE board = 'shared'").get();
    const journal = JSON.parse(String(row?.journal));
    expect(journal.map((r: { actor: string; command: string }) => [r.actor, r.command])).toEqual([
      ["principal-runtime", "go mouth"],
      ["principal-runtime", "go seep"],
      ["principal-runtime", "go choir"],
      ["principal-player", "go mouth"],
      ["principal-player", "go seep"],
      ["principal-player", "go choir"],
      [winner, "take tide bell"],
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
