// test-tier: 1
// test-seconds: 60
// test-claim: Every recorded singing stone win plays through a private world and two visitors share its clock.
// test-reason: Guest tools, world birth and steps need the Worker and PostgreSQL.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateGameWorld } from "@clockgrove/simulator";
import { expect, it } from "vitest";
import { caveFixture } from "../../../packages/simulator/test/cave-fixture.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { serving } from "./wickerfold-world.js";

const records = join(
  import.meta.dirname,
  "../../../packages/world-toolchain/test/playtest-records/before",
);
type Act = { kind: "move"; exit: string } | { kind: "pickup" | "deposit"; objectId: string };
const { livingAction: actionOf }: { livingAction: (action: Act) => object } = await import(
  new URL("../../../packages/world-toolchain/src/golden.mjs", import.meta.url).href
);
it("wins every recorded cave journey and lets either player move time", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "living-cave-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "pack");
  await writePack(pack, await caveFixture());
  const published = await privateGameDefinition(await localWorldSource(pack));
  expect(() =>
    createPrivateGameWorld(published!.definition, {
      issue: () => {
        throw new Error("unexpected issue");
      },
    }),
  ).toThrow("This pack plays only in a living world.");
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (_world, call) => {
      expect(await call("start_game")).toMatchObject({
        error: true,
        value: { error: "living-only" },
      });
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
      let first:string|undefined;
      for (const file of files.sort()) {
        const { calls,won } = JSON.parse(await readFile(join(records, file), "utf8"));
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
        const started=await play("play_start",undefined,calls[0].input);
        const {token}=started;
        const seen=await play("play_look",token);
        const told=({look,perceived,time,may}:typeof started)=>({look,perceived,time,undo:may.undo});
        const transcript=[told(started),told(seen)];
        expect(seen.look).toMatchObject({
          place: { id: "cave.hut" },
          elements: [{ id: "cave.lantern", heat: "burning" }],
        });
        const places = [];
        for (const { input } of calls.slice(2)) {
          const answer = await act(token, actionOf(input.action));

          transcript.push(told(answer));
          places.push([answer.look.place.id, answer.look.inventory]);
        }
        const text=JSON.stringify(transcript,null,2)+"\n";
        if(first===undefined){
          await expect(text).toMatchFileSnapshot("./living-cave.golden.json");
          first=text;
        }else expect(text).toBe(first);
        expect(places).toEqual([
          ["cave.hut", ["cave.key"]],
          ["cave.mouth", ["cave.key"]],
          ["cave.mouth", ["cave.key", "cave.stone"]],
          ["cave.hut", ["cave.key", "cave.stone"]],
          ["cave.hut", ["cave.key"]],
        ]);
        expect((await play("play_games", token)).ended).toMatchObject([
          { ending: "home", says: "The stone sings in the hut.", players: [win] },
        ]);
      }
      const ada = await play("play_start");
      expect((await play("play_hint", ada.token)).hint.text).toBe("Listen for the stone.");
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
