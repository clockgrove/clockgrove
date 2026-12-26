// test-tier: 0
// test-seconds: 12
// test-claim: A guest sets oak aside in Tallowmere and hears two explanations for dearer barrels.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("hears the cooper blame oak and the sawyer blame the cooper", { timeout: 300_000 }, async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "tallowmere-barrels-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      worker,
      path.resolve(import.meta.dirname, "../../../worlds/tallowmere"),
      path.join(directory, "games"),
    );
    await serve("provision", async (_world, call) => {
      const { token } = (await call("shared_join")).value;
      const quotes = async () => (await call("shared_look", { token })).value.quotes;
      expect(await quotes()).toBeUndefined();
      await call("shared_go", { token, exit: "yard" });
      const stock = { stockId: "tallowmere.barrels", money: "coin" };
      expect(await quotes()).toEqual([
        {
          ...stock,
          unitPrice: 6,
          speakers: [
            { id: "tallowmere.cooper", reason: "I have enough supplies at the usual price." },
          ],
        },
      ]);
      expect(
        (
          await call("shared_commons", {
            token,
            kind: "amount-divide",
            objectId: "tallowmere.oak",
            quantity: 2,
          })
        ).value.outcome,
      ).toMatchObject({ status: "committed" });
      expect(await quotes()).toEqual([
        {
          ...stock,
          unitPrice: 9,
          speakers: [
            {
              id: "tallowmere.cooper",
              reason:
                "It's the oak. I've barely a log left, and I doubt the next raft will come this week.",
            },
            {
              id: "tallowmere.sawyer",
              reason:
                "It's the cooper. He knows the raft is due at dawn, but he wants another coin.",
            },
          ],
        },
      ]);
    });
  });
});
