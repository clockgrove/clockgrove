// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A world owner copies a recorded journal turn into an isolated guest game with
//   player-only reads and hints.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { call, serve } from "./private-game-http.js";

it("copies the gallery turn without touching the winning game", async ({ onTestFinished }) => {
  const pack = await mkdtemp(join(tmpdir(), "private-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await writeLighthouseGame(
    pack,
    {
      points: [{ id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } }],
      win: { kind: "moved", spaceId: "beacon.tower" },
    },
    "forward",
  );
  const hour = 3_600_000;
  const day = 24 * hour;
  let now = 0;

  await serve(
    pack,
    async ({ origin, owner, player }) => {
      const { credential } = owner;
      const { answer } = await call(origin, "", credential, {});
      const path = `/${answer.gameId}`;
      const north = { kind: "move", exit: "north" };
      const up = { kind: "move", exit: "up" };
      const act = (action: object) => call(origin, `${path}/act`, credential, action);
      await act(up);
      await act(north);
      expect(await act(up)).toMatchObject({ turn: 2, score: 1, outcome: "won" });
      await call(origin, `${path}/assists`, credential, { enabled: true });
      expect(await call(origin, `${path}/hint`, credential)).toEqual({ assists: true, hint: null });
      const snapshot = async () => {
        const response = await fetch(`${origin}/v1/private-games${path}`, {
          headers: { authorization: `Bearer ${credential}` },
        });
        expect(response.status).toBe(200);
        return response.text();
      };
      const before = await snapshot();
      const [scope] = await readdir(join(pack, "state"));
      using db = new DatabaseSync(join(pack, "state", scope!, "games.sqlite"));
      const stored = db.prepare("SELECT state, expires_at FROM games WHERE id = ?");
      const original = stored.get(answer.gameId);
      now += day;
      const copy = `${path}/copy`;
      const denied = { error: "authorization_refused" };
      expect(await call(origin, copy, player.credential, { position: 2 }, 403)).toEqual(denied);
      expect(await call(origin, "/missing/copy", credential, { position: 2 }, 403)).toEqual(denied);
      expect(await call(origin, copy, credential, { position: 5 }, 404)).toEqual({
        error: "unknown-event",
      });
      expect(await call(origin, copy, credential, { position: 2, guest: false }, 400)).toEqual({
        error: "invalid-body",
      });
      const {
        answer: fork,
        token,
        identity,
      } = await call(origin, copy, credential, { position: 2 });
      expect(identity.issuer).toBe("urn:clockgrove:private-games");
      expect(fork.gameId).not.toBe(answer.gameId);
      expect(fork.guestId).not.toBe(answer.guestId);
      expect(fork).toMatchObject({
        turn: 1,
        score: 1,
        outcome: "playing",
        look: { name: "Chart gallery" },
      });
      expect(fork.look.exits).toEqual([{ name: "up" }]);
      const id = `/${fork.gameId}`;
      const read = (suffix: string) => call(origin, id + suffix, token);
      expect(await read("")).toEqual(fork);
      expect(await read("/hint")).toEqual({ hint: null });
      await call(origin, `${id}/assists`, token, { enabled: true });
      expect(await read("/hint")).toEqual({ assists: true, hint: up });
      const visit = { kind: "action", action: north, place: "Chart gallery" };
      const point = { kind: "point", cause: 2 };
      const journal = [
        { kind: "started", gameId: fork.gameId, guestId: fork.guestId, place: "Lighthouse hall" },
        visit,
        point,
      ];
      expect(await read("/journal")).toEqual({ assists: true, journal, refusals: [] });
      expect(await read("/recap")).toEqual({ assists: true, journal });
      expect(await read("/why?event=3")).toEqual({ assists: true, event: point, cause: visit });
      expect(await call(origin, path, token, undefined, 403)).toEqual(denied);
      expect(await call(origin, `${id}/copy`, token, { position: 1 }, 403)).toEqual(denied);
      expect(await call(origin, `${id}/undo`, token, {})).toMatchObject({ turn: 0, score: 0 });
      expect(await read("/hint")).toEqual({ assists: true, hint: north });
      expect(await read("/recap")).toEqual({
        assists: true,
        journal: [...journal, { kind: "undo", action: 2, place: "Lighthouse hall" }],
      });
      expect(await call(origin, `${id}/act`, token, { kind: "listen" })).toMatchObject({
        turn: 1,
        score: 0,
        outcome: "playing",
        look: { name: "Lighthouse hall" },
      });
      expect(stored.get(fork.gameId)?.expires_at).toBe(now + 14 * day);
      expect(stored.get(answer.gameId)).toEqual(original);
      expect(await snapshot()).toBe(before);
      const corrupt = db.prepare("UPDATE games SET state = json_remove(?, ?) WHERE id = ?");
      const state = stored.get(fork.gameId)!.state!;
      for (const [field, position] of [
        ["$.journal[1].event.spaceId", 2],
        ["$.journal[2].id", 2],
        ["$.journal[2]", 2],
        ["$.journal[3].action", 4],
      ] as const) {
        corrupt.run(state, field, fork.gameId);
        expect(await call(origin, `${id}/copy`, credential, { position }, 500)).toEqual({
          error: "durable_state_corrupt",
        });
      }
      expect(db.prepare("SELECT count(*) AS count FROM games").get()).toEqual({ count: 2 });
      now += 14 * day;
      expect(await call(origin, `${id}/copy`, player.credential, { position: 2 }, 403)).toEqual(
        denied,
      );
      expect(stored.get(fork.gameId)).toBeUndefined();
      expect(await call(origin, id, token, undefined, 403)).toEqual(denied);
      expect(stored.get(fork.gameId)).toBeUndefined();
    },
    () => now,
  );
}, 240_000);
