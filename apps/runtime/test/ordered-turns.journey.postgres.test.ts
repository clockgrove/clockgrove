// test-tier: 1
// test-seconds: 21
// test-claim: Ordered seats survive idle expiry and restart, rotate on an alarm and notify only the next player.
// test-reason: Real guest identities, Worker restarts, alarms and the PostgreSQL expiry sweep share the same journal.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { type Call, controlClock, serving } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const piece = "beacon.hammer";
const ordered = { rule: "ordered", end: { count: 1 } };
const game = async (call: Call, token: string) =>
  (await call("play_games", { token })).value.playing[0];
const pass = async (call: Call, token: string) =>
  (await call("action", { token, kind: "game-pass", gameId: "game-1" })).value.outcome;
it("rotates a town table and preserves a private turn across idle expiry and restart", async ({
  onTestFinished,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "ordered-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const pack = join(dir, "pack");
  await writePack(
    pack,
    await lighthouseSource((policy) => ({
      ...policy,
      sharedGuests: true,
      notebook: true,
      steppedOutBody: "out",
      games: [
        {
          id: "table",
          name: "Table",
          about: "Take the hammer.",
          start: { on: "world" },
          players: { min: 2, max: 2 },
          turns: {
            acts: ["take"],
            pieces: [piece],
            leaveOnExit: false,
            phases: [
              { ...ordered, id: "choose", first: 2, deadlineMs: 172800000, onTimeout: "pass" },
              { ...ordered, id: "quick", deadlineMs: 4000, onTimeout: "advance" },
              { ...ordered, id: "skip", deadlineMs: 3000, onTimeout: "pass" },
              { ...ordered, id: "last" },
            ],
          },
          endings: [
            {
              id: "tower",
              name: "Top",
              how: "Climb.",
              says: "Done.",
              when: { is: "player-in", space: "beacon.tower" },
              result: "win",
            },
          ],
        },
      ],
    })),
  );
  const script = bundleLocalWorker(dir);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, script, pack, join(dir, "games"));
    const sql = truthOf(fixture);
    const saved = await serve("provision", async (_world, call) => {
      expect((await controlClock(_world, { ..._world.scope }, "ResumeWorld")).ok).toBe(true);
      const enter = async () => (await call("play_join")).value;
      const a = await enter(),
        b = await enter(),
        watch = await enter();
      const turn = (await game(call, a.token)).turn;
      expect(turn).toMatchObject({
        id: "choose",
        player: { id: b.personaId, you: false },
        deadline: expect.any(String),
      });
      expect((await game(call, b.token)).turn).toMatchObject({
        deadline: turn.deadline,
        player: { you: true },
      });
      const take = async (token: string, thingId = piece) =>
        (await call("carry", { token, act: "pickup", thingId })).value.outcome;
      expect(await take(a.token)).toMatchObject({
        code: "out-of-turn",
        reason: `It is ${b.personaId}'s turn.`,
      });
      expect(await take(watch.token)).toMatchObject({ code: "not-playing" });
      expect(await take(a.token, "beacon.axe-01")).toMatchObject({ status: "committed" });
      const notices = async (token: string) =>
        (await call("play_notebook", { token })).value.entries.filter(
          (entry: { text: string }) => entry.text === "It is your turn in Table.",
        );
      expect(await notices(b.token)).toMatchObject([{ private: true }]);
      expect((await call("news", { token: b.token })).value.offered).toContainEqual(
        expect.objectContaining({ kind: "turn" }),
      );
      expect(await notices(a.token)).toHaveLength(0);
      expect(await notices(watch.token)).toHaveLength(0);
      expect(await take(b.token)).toMatchObject({ status: "committed" });
      const next = (await game(call, a.token)).turn;
      expect(next.player).toMatchObject({ id: a.personaId, you: true });
      expect(BigInt(next.deadline)).toBeGreaterThan(BigInt(turn.deadline));
      expect(await notices(a.token)).toHaveLength(1);
      expect(await pass(call, a.token)).toMatchObject({
        status: "committed",
        text: "You passed your turn in Table.",
      });
      expect((await game(call, b.token)).turn.id).toBe("quick");
      await expect
        .poll(async () => (await game(call, b.token)).turn.id, { interval: 200 })
        .toBe("skip");
      // Read both timeout handoffs from the journal even if a late reader missed a seat.
      await expect
        .poll(
          () =>
            sql(`SELECT string_agg(payload#>>'{fact,turn,holder,personaId}', ',' ORDER BY partition_sequence)
        FROM clockgrove.events WHERE payload#>>'{fact,turn,phase}'='skip'`),
          { interval: 200 },
        )
        .toBe(`${a.personaId},${b.personaId}`);
      await expect
        .poll(async () => (await game(call, b.token)).turn.id, { interval: 200 })
        .toBe("last");
      expect((await game(call, a.token)).turn).not.toHaveProperty("deadline");

      const { token, invitation, world } = (await call("play_start", {})).value;
      const friend = (await call("play_join", { invitation })).value;
      const before = (await game(call, friend.token)).turn;
      expect(BigInt(before.deadline)).toBeGreaterThan(BigInt(Date.now()) + 86400000n);
      expect(before).toMatchObject({ player: { you: true }, id: "choose" });
      return { token, worldId: world.worldId, turn: (await game(call, token)).turn };
    });
    // Age the disposable world's immutable decisions just as the expiry journey does.
    await sql(`SET session_replication_role = replica;
      UPDATE clockgrove.authority_decisions SET decided_at = decided_at - interval '400 days' WHERE world_id = '${saved.worldId}';
      UPDATE clockgrove_birth.kept_worlds SET played_at = played_at - interval '400 days' WHERE world_id = '${saved.worldId}'`);
    expect(await sql("SELECT clockgrove.expire_idle_worlds(20)")).toBe("0");
    expect(
      await sql(
        `SELECT count(*) FROM clockgrove_birth.kept_worlds WHERE world_id='${saved.worldId}' AND played_at > now() - interval '1 day'`,
      ),
    ).toBe("1");
    await serve("resume", async (_world, call) => {
      expect((await game(call, saved.token)).turn).toEqual(saved.turn);
      expect(await pass(call, saved.token)).toMatchObject({ code: "out-of-turn" });
    });
  });
});
