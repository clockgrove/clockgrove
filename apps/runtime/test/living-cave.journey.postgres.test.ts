// test-tier: 1
// test-seconds: 24
// test-claim: Every recorded singing stone win plays through a private world and two visitors share its clock.
// test-reason: Guest tools, world birth and steps need the Worker and PostgreSQL.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { caveFixture } from "../../../packages/simulator/test/cave-fixture.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import expected from "./living-cave.golden.json" with { type: "json" };
import { serving } from "./wickerfold-world.js";

const records = join(
  import.meta.dirname,
  "../../../packages/world-toolchain/test/playtest-records/before",
);
type Act = { kind: "move"; exit: string } | { kind: "pickup" | "deposit"; objectId: string };
const { livingAction }: { livingAction: (action: Act) => object | undefined } = await import(
  new URL("../../../packages/world-toolchain/src/golden.mjs", import.meta.url).href
);
function actionOf(action: Act) {
  const translated = livingAction(action);
  if (!translated) throw new Error("Unsupported recorded action");
  return translated;
}

it("wins every recorded cave journey and lets either player move time", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "living-cave-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "pack");
  await writePack(pack, await caveFixture());
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (world, call) => {
      async function play(name: string, token?: string, args: object = {}) {
        const { error, value } = await call(name, { ...(token && { token }), ...args });
        expect(error, JSON.stringify([name, value.error, value.reason])).toBe(false);
        expect(value.time).toMatchObject({ moves: "play" });
        return value;
      }
      const act = async (token: string, action: object) => {
        const reply = await play("play_act", token, { action });
        expect(reply.outcome.status, reply.outcome.code).toBe("committed");
        return reply;
      };
      const win = { result: "win", score: 1 };
      const files = await readdir(records);
      expect(files).toHaveLength(3);
      for (const file of files.sort()) {
        const { calls, won } = JSON.parse(await readFile(join(records, file), "utf8"));
        expect(won).toBe(true);
        expect(calls.map((c: { name: string }) => c.name)).toEqual([
          "start_game",
          "look",
          "act",
          "act",
          "act",
          "act",
          "act",
        ]);
        const started = await play("play_start", undefined, calls[0].input);
        const { token } = started;
        expect(token.length).toBeLessThanOrEqual(60);
        const scope = await guestScope(world.origin, token);
        expect(scope).toEqual(started.world);
        const turn = await poster(world.origin)(
          "/v1/runtime/visitors/turn",
          { scope: { version: 1, ...scope }, turnMedia: "available" },
          token,
        );
        expect(turn.status).toBe(200);
        const seen = await play("play_look", token);
        expect(seen.look.leader).toEqual({
          id: started.personaId,
          name: expect.stringMatching(/^Guest [0-9a-f]{6}$/),
          notice: "You lead this world. You can invite and remove players.",
        });
        const { id, name } = seen.look.leader;
        expect(seen.look.you).toEqual({ kind: "visitor", id, name });
        // Each start is a new guest, so the recording leaves out who that is.
        const told = ({
          look: { leader: _, you: __, ...look },
          perceived,
          time,
          may,
        }: typeof started) => ({
          look,
          perceived,
          time,
          undo: may.undo,
        });
        const transcript = [told(started), told(seen)];
        let last = seen;
        expect(seen.look).toMatchObject({
          place: { id: "cave.hut" },
          elements: [{ id: "cave.lantern", heat: "burning" }],
        });
        for (const { input } of calls.slice(2)) {
          last = await act(token, actionOf(input.action));
          if (transcript.length === 2) {
            // Smallest compact UTF-8 answers to these recordings before filtering (#3670).
            const sizes = [seen, last].map((reply) => Buffer.byteLength(JSON.stringify(reply)));
            expect(sizes[0]).toBeLessThan(2522);
            expect(sizes[1]).toBeLessThan(2901);
          }
          transcript.push(told(last));
        }
        expect(transcript, file).toEqual(expected);
        // The player's own ending is their private notice, with their result.
        expect(last.items.at(-1)).toMatchObject({
          category: "game",
          private: true,
          text: "The stone sings in the hut. You won.",
        });
        expect((await play("play_games", token)).ended).toMatchObject([
          { ending: "home", says: "The stone sings in the hut.", players: [win] },
        ]);
      }
      const ada = await play("play_start");
      expect((await play("play_hint", ada.token)).hint.text).toBe("Take another look around.");
      const go = (token: string, exit: string) => act(token, { kind: "go", exit });
      await go(ada.token, "mouth");
      expect((await play("play_recap", ada.token)).look.place.id).toBe("cave.mouth");
      expect((await play("play_undo", ada.token)).look.place.id).toBe("cave.hut");
      const bo = await play("play_join", undefined, { invitation: ada.invitation });
      await go(bo.token, "mouth");
      await go(bo.token, "hut");
      await act(bo.token, actionOf({ kind: "pickup", objectId: "cave.key" }));
      const out = await play("play_leave", bo.token, { stepOut: true });
      expect(out.may.act.map((a: Act) => a.kind)).not.toContain("go");
      const left = await go(ada.token, "mouth");
      expect(left.outcome.others).toEqual([{ personaId: bo.personaId, steppedOut: "out" }]);
      await act(ada.token, actionOf({ kind: "pickup", objectId: "cave.stone" }));
      const home = await go(ada.token, "hut");
      expect(home.look.elements).toContainEqual(
        expect.objectContaining({ id: "cave.lantern", heat: "charred", ash: true }),
      );
      const back = await act(bo.token, { kind: "say", text: "Back." });
      expect(back.look.inventory).toBeUndefined();
      expect(back.look.things).toContainEqual(expect.objectContaining({ id: "cave.key" }));
      expect(back.look.place.id).toBe("cave.hut");
      expect(back.outcome.clockChanges.length).toBeGreaterThan(0);
      await act(ada.token, actionOf({ kind: "deposit", objectId: "cave.stone" }));
      expect((await play("play_games", bo.token)).ended).toMatchObject([
        { ending: "home", players: [win, win] },
      ]);
    });
  });
});
