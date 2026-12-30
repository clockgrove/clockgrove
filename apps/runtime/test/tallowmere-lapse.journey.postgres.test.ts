// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: In a live Tallowmere a built room its owner stops tending warns them, lapses in sight of
//  a guest inside, who walks out of the bare lot and builds there, and the journal replays to the head
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { serving } from "./wickerfold-world.js";

const DAY = 86_400_000;
/** What the variant pack counts for each of its days. */
const TICK = 10_000;
const LOT = "tallowmere.lot-1";

/**
 * Tallowmere whose rule counts ten seconds for each day: its cat decides every few seconds, too often to pass a
 * month in a test.
 */
async function hurried(directory: string) {
  const pack = path.join(directory, "tallowmere");
  await cp(path.resolve(import.meta.dirname, "../../../worlds/tallowmere"), pack, {
    recursive: true,
  });
  const file = path.join(pack, "resources/policies/visitors.json");
  const manifest = path.join(pack, "manifest.json");
  const before = await readFile(file, "utf8");
  const after = before
    .replace(`"afterMs":${30 * DAY}`, `"afterMs":${30 * TICK}`)
    .replace(`"warnMs":${7 * DAY}`, `"warnMs":${7 * TICK}`);
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  await writeFile(file, after);
  await writeFile(
    manifest,
    (await readFile(manifest, "utf8")).replace(sha256(before), sha256(after)),
  );
  return pack;
}

it("frees a Tallowmere lot whose room nobody tended, and strands no one in it", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "tallowmere-lapse-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      workerScript,
      await hurried(directory),
      path.join(directory, "games"),
    );
    await serve("provision", async (world, call) => {
      const post = async (url: string, body: object): Promise<any> =>
        (
          await fetch(url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${world.owner.credential}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...world.scope, ...body }),
          })
        ).json();
      // One call passes a bounded number of the cat's decisions.
      const advance = async (throughMs: number) => {
        for (let at = 0, calls = 0; at < throughMs; calls += 1) {
          expect(calls).toBeLessThan(8);
          at = Number((await post(world.clock.advance, { throughMs })).simulationTime);
        }
      };
      const a = (await call("shared_join")).value;
      const b = (await call("shared_join")).value;
      const go = async (token: string, ...exits: string[]) => {
        let value: any;
        for (const exit of exits) value = (await call("shared_go", { token, exit })).value;
        return value;
      };
      const commons = async (token: string, kind: string, args = {}) =>
        (await call("shared_commons", { token, kind, ...args })).value.outcome;
      const room = { exit: "door", returnExit: "back", name: "Loom Room", description: "Reeds." };

      await go(a.token, "yard", "east plot");
      await commons(a.token, "claim");
      expect(await commons(a.token, "build", room)).toMatchObject({ status: "committed" });
      await go(a.token, "door", "back");
      await go(b.token, "yard", "east plot", "door");
      const claims = async () => (await call("shared_look", { token: a.token })).value.claims;
      const built = Number((await claims())[0].lapsesAt) - 30 * TICK;
      // A keeps the plot two ticks on and never goes back to the room.
      await advance(built + 2 * TICK);
      expect(await commons(a.token, "keep")).toMatchObject({ status: "committed" });
      await advance(built + 24 * TICK);
      const [due, kept] = await claims();
      expect(due).toMatchObject({
        spaceId: LOT,
        lapsesAt: String(built + 30 * TICK),
        notice: expect.stringMatching(
          /^The claim on Loom Room lapses at .* unless it is tended\.$/u,
        ),
      });
      expect(kept.spaceId).toBe("tallowmere.east-plot");
      expect(Number(kept.lapsesAt)).toBeGreaterThanOrEqual(built + 32 * TICK);
      expect(kept.notice).toBeUndefined();
      // A world whose pack lapses claims offers news of it.
      expect((await call("news", { token: a.token })).value.offered).toContainEqual({
        kind: "claim",
        description: "A place you claimed is about to lapse.",
        staleAfterHours: 24,
      });

      await advance(built + 30 * TICK);
      const left = (await call("shared_look", { token: b.token })).value;
      expect(left.perceived).toContain("Nobody tended this place, and the claim on it has lapsed.");
      expect(left.exits).toMatchObject([{ id: "out", to: "tallowmere.square" }]);
      expect((await go(b.token, "out", "yard", "west plot")).look.place.id).toBe(
        "tallowmere.west-plot",
      );
      await commons(b.token, "claim");
      expect(
        await commons(b.token, "build", { ...room, name: "Dye House", returnExit: "outside" }),
      ).toMatchObject({ status: "committed" });
      expect((await go(b.token, "door")).look.place.id).toBe(LOT);

      // The same lot now holds a different room, unseen by its previous owner.
      const map = await poster(world.origin)(
        "/v1/runtime/visitors/map",
        { version: 1, ...(await guestScope(world.origin, a.token)) },
        a.token,
      );
      expect(await map.json()).toHaveProperty(
        "places",
        expect.arrayContaining([
          {
            spaceId: LOT,
            name: "Loom Room",
            light: "daylight",
            exits: [{ name: "back", taken: true, to: "tallowmere.east-plot" }],
          },
        ]),
      );

      const journal = (body: object) =>
        post(`${world.origin}/v1/runtime/journal`, { schemaVersion: 1, ...body });
      const { journalHead } = (await journal({})) as { journalHead: unknown };
      expect(await journal({ replayTo: journalHead })).toMatchObject({
        replay: { status: "replayed", matchesLive: true },
      });
    });
  });
});
