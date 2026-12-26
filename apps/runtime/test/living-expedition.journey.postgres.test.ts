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
import { guestScope, poster } from "./guest-shared-world.js";
import { undoing } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

it("brings the humming stone home by both Expedition routes", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-expedition-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(import.meta.dirname, "../../../packages/simulator/test/fixtures/expedition");
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (world, call) => {
      const { command } = undoing(world, call, truthOf(fixture));
      expect(await call("start_game")).toMatchObject({
        error: true,
        value: { error: "living-only" },
      });
      const lamp = "cave.lantern";
      const take = (thingId: string) => ({ kind: "carry", act: "pickup", thingId });
      for (const refill of [false, true]) {
        const start = await call("play_start");
        expect(start).toMatchObject({ error: false, value: { time: { moves: "play" } } });
        expect(start.value.may.act).toContainEqual({ kind: "light" });
        const { token, personaId, invitation } = start.value;
        const scope = await guestScope(world.origin, token);
        const who = { token, personaId };
        const light = { kind: "light", target: lamp };
        const act = async (action: object) => {
          const reply = await call("play_act", { token, action });
          expect(reply, JSON.stringify([action, reply.value.outcome])).toMatchObject({
            error: false,
            value: { outcome: { status: "committed" } },
          });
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
          const view = await poster(world.origin)(
            "/v1/runtime/visitors/look",
            { version: 1, ...scope },
            token,
          );
          expect(await view.json()).toMatchObject({
            soundChanges: [
              { kind: "sound-stopped", text: "The hum stops." },
              { kind: "sound-returned", text: "The hum returns." },
            ],
          });
          expect((await call("play_act", { token, action: light })).value.outcome).toMatchObject({
            status: "refused",
            code: "state-condition",
          });
          await go("stairs", "ledge", "gallery");
          const dark = await call("play_act", { token, action: take("cave.stone") });
          expect(dark.value.outcome).toMatchObject({ status: "refused", code: "state-condition" });
          await go("ledge", "stairs", "seep");
          oil(await act({ kind: "amount-join", objectId: "cave.oil", withObjectId: lamp }), 6);
          await act(light);
          await go("stairs", "ledge");
        } else {
          oil(await go("mouth", "seep", "stairs", "ledge"), 6);
          await act(light);
        }
        await go("gallery");
        oil(await act(take("cave.stone")), refill ? 1 : 3);
        await go("ledge", "stairs", "seep", "mouth", "hut");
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
          await act({ kind: "sleep", minutes: 32 });
          const action = { kind: "fatal", agree: ["harm", "fatal"] };
          const confirmCommandId = await command(
            scope,
            who,
            "visitor.care",
            { action },
            "confirmation-required",
          );
          await command(scope, who, "visitor.care", { action, confirmCommandId });
        }
      }
    });
  });
});
