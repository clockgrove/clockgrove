// test-tier: 1
// test-seconds: 60
// test-claim: Both Expedition walks win with timed oil, a shared ending and confirmed death.
// test-reason: Guest actions, a private clock and consent cross the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("brings the humming stone home by both Expedition routes", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-expedition-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(import.meta.dirname, "../../../packages/simulator/test/fixtures/expedition");
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (_world, call) => {
      const lamp = "cave.lantern";
      const take = (thingId: string) => ({ kind: "carry", act: "pickup", thingId });
      for (const refill of [false, true]) {
        const start = await call("play_start");
        expect(start).toMatchObject({ error: false, value: { time: { moves: "play" } } });
        expect(start.value.may.act).toContainEqual({ kind: "light", target: lamp });
        const { token, personaId, invitation } = start.value;
        const light = { kind: "light", target: lamp };
        const changes: object[] = [];
        const low = "The lantern is burning low: 2 of 6 left.";
        const out = "The lantern goes out.";
        const notices: string[] = [];
        const act = async (action: object) => {
          const reply = await call("play_act", { token, action });
          expect(reply, JSON.stringify([action, reply.value.outcome])).toMatchObject({
            error: false,
            value: { outcome: { status: "committed" } },
          });
          for (const { change, text } of reply.value.items ?? []) {
            if (text === low || text === out) notices.push(text);
            if (change) changes.push({ kind: change.kind, text: text.split(" Why? ")[0] });
          }
          return reply.value.look;
        };
        const go = async (...exits: string[]) => {
          let look;
          for (const exit of exits) {
            look = await act({ kind: "go", exit });
            expect(look.place.id).toBe("cave." + exit);
          }
          return look;
        };
        const oil = (look: { counted: unknown }, count: number) => {
          expect(look.counted).toContainEqual(expect.objectContaining({ id: lamp, count }));
        };
        const friend = refill ? undefined : (await call("play_join", { invitation })).value.token;
        oil(await act(take(lamp)), 6);
        if (refill) {
          await act(light);
          await go("mouth", "seep");
          for (const left of [2, 1, 0]) {
            oil(await act({ kind: "sleep", minutes: 1 }), left);
          }
          expect(notices).toEqual([low, out]);
          expect(changes).toEqual([
            { kind: "sound-stopped", text: "The hum stops." },
            { kind: "sound-returned", text: "The hum returns." },
          ]);
          expect((await call("play_act", { token, action: light })).value.outcome).toMatchObject({
            status: "refused",
            code: "state-condition",
          });
          await go("stairs", "ledge", "gallery");
          const dark = await call("play_act", { token, action: take("cave.stone") });
          expect(dark.value.outcome).toMatchObject({ status: "refused", code: "state-condition" });
          await go("ledge", "stairs", "seep");
          const fill = { kind: "amount-join", objectId: "cave.oil", withObjectId: lamp };
          const supply = (look: { counted: unknown }, count: number) =>
            expect(look.counted).toContainEqual(expect.objectContaining({ id: "cave.oil", count }));
          supply(await act(take("cave.oil")), 6);
          expect((await call("play_look", { token })).value.may.act).toContainEqual(fill);
          oil(await act(fill), 6);
          expect((await call("play_look", { token })).value.may.act).not.toContainEqual(fill);
          supply(await act({ kind: "sleep", minutes: 3 }), 3);
          await act(light);
          oil(await act({ kind: "extinguish", target: lamp }), 5);
          const topped = await act(fill);
          oil(topped, 6);
          supply(topped, 3);
          supply(await act({ kind: "sleep", minutes: 4 }), 6);
          await act({ kind: "carry", act: "drop", thingId: "cave.oil" });
          await act(light);
          await go("stairs", "ledge");
        } else {
          oil(await go("mouth", "seep", "stairs", "ledge"), 6);
          await act(light);
        }
        await go("gallery");
        oil(await act(take("cave.stone")), refill ? 1 : 3);
        if (refill) {
          const spent = await act({ kind: "sleep", minutes: 1 });
          expect(spent.light).toBe("dark");
          expect(notices).toEqual([low, out, low, out]);
        }
        await go("ledge", "stairs", "seep", "mouth", "hut");
        if (friend) {
          const away = await call("play_look", { token: friend });
          expect(away.error).toBe(false);
          expect(away.value.perceived).not.toContain(low);
          expect(away.value.perceived).not.toContain(out);
        }
        expect(notices).toEqual(refill ? [low, out, low, out] : [low, out]);
        const win = { result: "win", score: 1 };
        expect((await call("play_games", { token: friend ?? token })).value.ended).toMatchObject([
          {
            ending: "home",
            players: refill
              ? [win]
              : expect.arrayContaining([
                  expect.objectContaining({ ...win, id: personaId }),
                  expect.objectContaining({ result: "win", score: 0, you: true }),
                ]),
          },
        ]);
        if (refill) {
          expect((await act({ kind: "rest", minutes: 32 })).condition.fatal).toBe(true);
          const warning = await call("play_act", { token, action: { kind: "fatal" } });
          expect(warning.value.outcome).toMatchObject({
            status: "refused",
            code: "confirmation-required",
            confirm: expect.any(String),
            reason: expect.any(String),
          });
          await act({ kind: "fatal", confirm: warning.value.outcome.confirm });
        }
      }
    });
  });
});
